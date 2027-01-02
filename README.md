# package-registry-manager

Inspect a source repository, identify its publishable packages, and walk a
maintainer through secure registry setup. Equivalent Rust and JavaScript CLIs
cover the maintained language ecosystems in the hive-mind CI/CD guidance.

[![CI/CD Pipeline](https://github.com/link-foundation/package-registry-manager/actions/workflows/release.yml/badge.svg)](https://github.com/link-foundation/package-registry-manager/actions/workflows/release.yml)
[![Security](https://github.com/link-foundation/package-registry-manager/actions/workflows/security.yml/badge.svg)](https://github.com/link-foundation/package-registry-manager/actions/workflows/security.yml)
[![License: Unlicense](https://img.shields.io/badge/license-Unlicense-blue.svg)](http://unlicense.org/)

See [Provider workflows](docs/provider-workflows.md) for account selection,
Conan Audit, remote publication, CI health and NuGet release verification.

Account scans and setup are available in both ports:

```sh
package-registry-manager inspect --org link-foundation
package-registry-manager plan --user LOGIN --format json
package-registry-manager setup --org link-foundation --all --execute --browser-import auto
```

Scans read matched manifests and workflows from GitHub trees. Account setup shares
one browser, groups npm approvals, and uses CI evidence to preserve healthy tokens
or verify replacements before revocation. `--secret-name '{REGISTRY}_TOKEN_{REPO}'`
selects custom credential names.

Account scans print progress to stderr (`[37/169] owner/repository`) and stream
text inspection results as each repository finishes. JSON inspection remains one
report on stdout. Repository, manifest, registry lookup, and release-log failures are
included in each repository's `error` and structured `errors` fields; valid
packages and later repositories are retained. The command exits nonzero after
printing all results, and `setup --org ORG --all` still plans the usable packages.
Release health checks only the latest default-branch push or manual run of each
detected publishing workflow; it downloads logs only when that run failed.
Expired logs retain the failed run's URL and conclusion alongside the error.
Account `plan` and `setup` JSON reports also include a `plans` array.

Without `--repository`, online commands prefer the current repository's
organization, then a sole organization membership, then the signed-in GitHub
user. Multiple memberships fall back to the user; select an organization with
`--org`. If GitHub account discovery is unavailable, the current directory is
inspected. Explicit `--repository` (including `--repository .`), `--ref`, and
local `--offline` commands keep local scope. Both CLIs' GitHub dependency needs
Node.js 26.14 or newer and npm; JavaScript checks the runtime before loading it.

See the [bootstrap, wrapper and credential guide](docs/registry-setup.md) for branch/PR setup, dual npm names, registry policies and integration limits.

## Features

- Discovers package manifests recursively while ignoring generated dependency,
  build, virtual-environment, and vendor directories.
- Supports npm, crates.io, PyPI, Go modules, NuGet, Maven Central, Packagist,
  and container images on Docker Hub and GitHub Container Registry.
- Checks package presence and exact manifest versions. Plans first publication,
  trusted publishing setup, and later releases through the existing release workflow.
- Takes a never-published npm package to OIDC trusted publishing with one
  command. The only maintainer input is browser sign-in and 2FA; the CLI never
  reads, creates, or asks for an npm access token. Web sign-in
  (`npm login --auth-type=web`) and trusted publishing are the default for every
  registry: access tokens are avoided unless a registry offers no other option
  and the maintainer already has one.
- Emits deterministic text or JSON setup plans for automation and review.
- Uses each ecosystem's official CLI for local validation, with exact argument
  arrays through
  [command-stream](https://github.com/link-foundation/command-stream).
- Reuses one dedicated browser profile for npm sign-in, publish approvals
  and publisher forms. Other web-auth links follow `--browser`; an explicit
  `--open-with` selects a browser application. Forms are filled through
  [browser-commander](https://github.com/link-foundation/browser-commander),
  which launches it the way a maintainer would start it by hand: no
  automation switches and `navigator.webdriver === false`.
- Prefills npm trusted-publisher fields from the GitHub remote and release
  workflow, then requires explicit confirmation before submitting.
- Publishes only the very first version of a package that does not exist yet,
  from a clean temporary worktree of the default branch and after explicit
  confirmation. Every later release goes through CI with trusted publishing.
- Ships equivalent Rust and JavaScript implementations with fixture-based unit
  and CLI integration tests.

## Quick Start

Build the Rust CLI from the repository:

```bash
cargo build --release --manifest-path rust/Cargo.toml
./rust/target/release/package-registry-manager inspect --repository /path/to/repo
```

Or run the JavaScript CLI with Node.js 26.14 or newer:

```bash
cd js
npm ci
node src/cli.mjs inspect --repository /path/to/repo
```

The global options may appear before or after the subcommand in the Rust CLI.
The JavaScript CLI accepts them in either position as well.

Generate all setup plans without executing anything:

```bash
cargo run --manifest-path rust/Cargo.toml -- plan --repository /path/to/repo
cargo run --manifest-path rust/Cargo.toml -- plan --repository /path/to/repo --registry npm --format json

node js/src/cli.mjs plan --repository /path/to/repo
node js/src/cli.mjs plan --repository /path/to/repo --registry npm --format json
```

Review npm setup as a dry run, then run the whole flow:

```bash
cargo run --manifest-path rust/Cargo.toml -- setup --repository /path/to/repo --registry npm
cargo run --manifest-path rust/Cargo.toml -- setup --repository /path/to/repo --registry npm --execute

node js/src/cli.mjs setup --repository /path/to/repo --registry npm
node js/src/cli.mjs setup --repository /path/to/repo --registry npm --execute
```

If more than one package targets the selected registry, add
`--package <package-name>`. Add `--verbose` when troubleshooting to show the
exact validation commands and their output. Tracing is off by default.

Set up every publishable package together with `setup --all --execute` in
either CLI. An optional `--registry` limits the batch. The run reuses one
automated browser and existing registry sign-ins, keeps them for the next run
(`--sign-out` ends them at the end), and prints a per-package summary. If a package fails, cleanup still runs and the
summary identifies the remaining packages as `not-run`.

For npm, crates.io and PyPI, inspection follows repository scripts invoked by
workflow jobs, including Node.js, shell and Python scripts. It reports the
calling job. When CI has no publishing job, inspection and planning warn that
releases will not reach the registry, and setup offers a draft pull request
adding the missing jobs to the workflow already used by the other registries.
The complete YAML is shown before confirmation. The proposal starts from the
default branch in a temporary worktree and pushes a new `prm/publish-jobs-*`
branch. Review its triggers, versioning and build dependencies, merge it, then
re-run setup to attach the publishers to that workflow file.

Use `--add-publish-job --workflow release.yml` to choose a proposal target when
the repository has multiple publishing workflows; `--environment` chooses a
shared GitHub environment. Without `--add-publish-job`, an explicit `--workflow`
remains an override for trusted-publisher attachment. Generated jobs use OIDC:
npm 11 with provenance and public access, crates.io's authentication action,
and PyPI's publishing action. They grant `id-token: write` and require no
long-lived npm token.

### Safety model

`inspect` and `plan` read local files and make anonymous, read-only lookups on
the public registries to learn whether each package exists and already uses
trusted publishing. `--offline` skips the lookups; unknown state keeps every
conditional step in the plan. `setup` is a dry run (`--dry-run`) unless
`--execute` is present.

With `--execute`, each step that changes something outside the local machine
asks first: the first publish, deleting a leftover `NPM_TOKEN` secret, setting
GitHub variables and secrets, and submitting a browser form. `--yes` answers
those prompts in advance for a supervised run. Registry sign-in uses each
tool's own web login, so credentials, cookies, and tokens never pass through
the CLI and are never logged. The session the CLI opened is signed out and the
temporary worktree removed when the run ends, even after a failure.

Web-auth URLs printed by npm (`npm login --auth-type=web`, `npm publish`
2FA and `npm trust`) open in the same dedicated automated profile as publisher
forms, so browser sign-in carries over to every approval. Other web-auth links
follow `--browser default|automated`. With `default`, the CLI detects and names
the system browser and uses its URL handler. `--open-with <app>` explicitly
opens links in another application (`open -a <app>` on macOS, `<app> <url>`
elsewhere); it cannot be combined with `--no-browser`.

npm's login and approval links stay valid for about 5 minutes, so every link
is printed with its deadline, such as `Sign in within about 5 minutes (until
14:05).`; approval links add a reminder that npm asks for the 2FA code on the
page. When npm offers the five-minute cooldown, the automated browser
checks the box, verifies it stayed checked, and clicks **Use security key**
once while approval is pending. It retries once after an explicit dismissal
or failed launch. The dedicated Chrome profile stays in the background on macOS.
With Accessibility access, PRM raises the window once when it detects an npm
Touch ID or security-key dialog that needs attention. Without that access,
bring the window forward yourself if needed.
The CLI watches for page errors, expiry, and unsuccessful npm exits and asks
npm for a fresh link after an explicit expiry, up to 3 links in total.
A 404 from the approval polling endpoint ends the session. Check registry
state and resume setup when available to respond.

When the link opens in your own Chromium browser (the detected default browser
or `--open-with <app>` on macOS), the CLI reads that tab through Apple Events
JavaScript: it focuses the password field so Chrome offers the saved npm
login, submits the form once the saved password is filled, presses **Use
security key**, and closes the tab when npm reports an expired or invalid
link, so the run requests a fresh one instead of leaving a dead tab behind.
Only the Touch ID touches Chrome itself asks for stay manual. This needs the
one-time setting **View → Developer → Allow JavaScript from Apple Events**;
without it the CLI prints that hint once and leaves the page to you.
`--no-browser` and non-Chromium browsers stay manual.

For the Rust CLI, opt into this macOS flow with `--open-with "Google Chrome"`
and `--browser default`. The CLI waits while the console is locked and
resumes polling after unlock without activating the browser. npm may expire the link during that
pause, in which case the CLI requests a fresh link. Approve WebAuthn with
Touch ID or your security key and confirm browser autofill if prompted.

The CLI uses an existing npm login when available. If it needs to sign in,
it keeps an isolated `npm-session/npmrc` alongside the dedicated browser profile.
Verification and setup reuse the session while `npm whoami` succeeds.
npm ends the session token after two hours. `--sign-out` runs `npm logout` at
the end instead, except after a naming refusal, which keeps the session for a
renamed retry.

The automation profile holds npm approvals and publisher forms. Do not pass a normal browser profile to
`--browser-profile`; Chrome 136 and newer intentionally restrict automation of
the default profile. The default is an isolated, reusable profile in the
per-user state directory, outside any repository:

| OS      | Default `--browser-profile`                                                                                              |
| ------- | ------------------------------------------------------------------------------------------------------------------------ |
| macOS   | `~/Library/Application Support/package-registry-manager/browser-profile`                                                 |
| Linux   | `$XDG_STATE_HOME/package-registry-manager/browser-profile`, or `~/.local/state/package-registry-manager/browser-profile` |
| Windows | `%LOCALAPPDATA%\package-registry-manager\browser-profile`                                                                |

The profile holds registry session cookies, so it must never be committed.
When `--browser-profile` points inside a Git work tree, the CLI writes a
`.gitignore` containing `*` before the browser starts (into
`.package-registry-manager/` for `.package-registry-manager/browser-profile`,
otherwise into the profile) and refuses to continue if `git check-ignore`
still reports the profile as not ignored. A profile left in
`.package-registry-manager/browser-profile` by an earlier release is protected
the same way, with a warning to delete it.

Both CLIs reuse a running Chromium browser for the dedicated profile. They can
also find a browser started with a fixed loopback debugging port before an
endpoint was recorded. Use `PRM_BROWSER_CDP_PORT` to specify the port explicitly
and pass the same dedicated `--browser-profile`.
Each npm approval opens in the same tab and replaces the previous link.

Use `--keep-browser-open` to leave a dedicated Chromium window running
after setup. Subsequent commands can reuse it without repeating the flag.
Use the same profile and close the window to stop the session. Reserve
the window for automation because PRM closes extra tabs. In Rust, seed
custom preferences and full-profile imports before starting the slot.
Repeat `--repository` with `setup --all` to share a browser across checkouts.

```sh
package-registry-manager setup --repository ../one --repository ../two --registry crates-io --all --keep-browser-open --execute
package-registry-manager-js status --repository ../one --registry crates-io --verify-publishers
```

Both implementations of `status` and `inspect` can read npm and crates.io settings with
`--verify-publishers`. Use a signed-in profile. The same option works for
planning and setup. JavaScript also checks an already running dedicated
profile. The settings check distinguishes a configured publisher from a
release that used it. With no authenticated settings, current configuration
remains unknown. Setup checks for an exact match before sending a request
to attach trust and confirms the result by reading settings again.

For `status`, use `--require-ready` to check automatic publishing
independently of `--require-published`, which checks the expected release.
Use both to require both conditions. An unavailable setting, historical
provenance or a recent receipt alone cannot establish readiness. Use
`--verify-publishers` to read signed-in PyPI and NuGet settings as well.
For containers, `--container-tag TAG` selects the tag to check.

For npm, `publisher_settings_verified` covers identity and grants.
`publisher_validation` reports the provider's validation or expiry evidence.
An `identity-only` result leaves the exchange unverified. A 404 alone never
authorizes replacement. If npm explicitly confirms expiry, only an authorized
maintainer should revoke the exact ID, restore the same workflow, environment
and grants, and verify a new ID. Complete a trusted publication within the
[two-day validation window](https://docs.npmjs.com/trusted-publishers/).

Use `status --registry npm --package NAME --workflow js.yml --run ID --verify-publishers --verify-release`
to investigate an existing release tag. In both CLIs this status command
reads job logs and workflow history without dispatching or retrying jobs.
`release_evidence.npm` separates exchange and publish acceptance from
registry visibility. For public npm packages it streams the exact archive
(up to 128 MiB), verifies SHA-512 and attempts a clean install with lifecycle
scripts disabled. It reports executable links without running package code.
An npm bin warning alone cannot establish a missing command. The verifier
retries transient reads up to three times with exponential backoff and
respects Retry-After and remaining cache lifetime. A wait over five minutes
is reported instead of retrying early. Recheck visibility before another write.
The JavaScript `probePackage` option `requireIntegrity` checks archive bytes
without installing. `integrity_valid` describes metadata and
`tarball_verified` describes the downloaded bytes.

For gated workflows, inspect `authentication_gate` for the selected method and
`authentication_consumers` for each job's environment and role. A release-only
variable can leave unscoped checks on token fallback. Match the publisher's
workflow and environment before enabling a gate. Run an authentication-only
check on a permitted branch and retain the fallback until a real release
confirms OIDC publication. `authentication_evidence` keeps successful exchanges
separate from uploads.

A matching npm receipt less than two hours old gives `recently-confirmed`
readiness. A later failing identity check can contradict the receipt. Neither
changes the provenance of a version published during bootstrap. To smoke-test
an installed binary after reviewing it, set
`PRM_REVIEWED_BIN_SMOKE=@org/package:bin:--version` for setup.

Use `status --wait` on a checkout to follow the selected workflow, or
`--run ID` to inspect a specific run. A failed wait returns a nonzero status.
For an account scan use `--org` or `--user` without run selection or waiting.
Use `--no-release` to skip release diagnostics. Strict checks require a
nonempty set of targets.

Online `inspect` and release status report classic branch protection,
matching rulesets and push restrictions when GitHub permits these reads.
A preparation workflow can require a release App whenever a ref is protected,
even when ordinary pushes are allowed. Review the workflow guard and the
reported branch settings before retrying. PRM does not change protection
or grant access to an App.

Select targets with `--registry` and `--package` before network checks.
Use `status --offline` on a local checkout to skip registry, browser and
GitHub requests. Account discovery, run selection, waiting and authenticated
verification require online access. JSON reports group runs in `releases`
and retain the first in `release` for compatibility. Review excluded copies
and possible name collisions separately from the release targets.

For npm, sign in with `npm login`. If npm requires approval to list publishers,
`--verify-publishers` opens the approval link through the setup browser.
A successful `npm trust github` also records the public repository, workflow
and environment under `npm-trust` in the per-user state directory. For two
hours a matching receipt can prevent another attach when the CLI cannot read
settings. Live settings take precedence. No OTP or registry token is stored.
Crates.io retries transient reads up to three attempts per page. If signed
out, use `--verify-publishers --keep-browser-open`, sign in with GitHub in
that window, then rerun the check with the same profile.

When the dedicated browser is closed, the tool starts the installed Chrome
channel with its default launch settings. Launch options include:

- `--browser-executable <path>` launches a specific browser binary instead of
  the channel's.
- `--browser-channel <channel>` selects any browser with a launch control
  protocol in Browser Commander's catalogue, including Opera, Opera GX, Yandex, Vivaldi, Arc,
  Whale, 360, QQ, and Sogou. Existing aliases such as `msedge` also work.
  Firefox, Firefox Developer/Nightly, LibreWolf, Waterfox, Zen, Floorp and Tor
  use WebDriver BiDi. Install Firefox (or the chosen fork) and geckodriver;
  JavaScript includes selenium-webdriver, while Rust uses native WebDriver.
  Each Firefox variant uses its own dedicated profile beside the default
  Chromium profile. `--help` lists launchable channels from the dependency.
- `--browser-import <browser>[:<profile>]` copies
  cookies, history, and other data from one of your browser profiles into the
  dedicated profile before it starts, so registry sessions carry over without
  automating your real profile. `default` takes the system default browser
  and `auto` discovers registry cookies and pauses if multiple profiles match.
  Both CLIs accept every id in Browser Commander's public catalogue, including
  Safari, Safari Technology Preview, Opera, Vivaldi, Arc, and Firefox forks.
  The import list, default-browser identification, and display names come from
  that catalogue. Invalid imports list all sources and discovered installed
  executables or profile roots, without reading cookies.
  `--browser-import-scope domains` imports only the cookies of the registry's
  sign-in domains (`crates.io` and `github.com` for crates.io, `npmjs.com`
  for npm, `pypi.org` and `github.com` for PyPI) instead of the whole profile;
  it is the default for `default`, `auto`, and all Firefox-target imports.
  Sign-in reuses a verified session, then prefers passkeys, direct sign-in
  through the registry or its native provider, and finally GitHub where supported.
  NuGet can require Microsoft account entry before offering a passkey.
  Complete any provider approval in the browser. A pending approval does
  not expire into an automatic attempt with another identity.
- Without `--browser-import`, PRM leaves other profiles alone. Native discovery
  checks the current origin for WebAuthn and AutoFill support. The OS or
  browser controls the picker, including Apple Passwords / iCloud Keychain
  and third-party providers when enabled. PRM cannot enumerate their contents.
  Browser installation and support for an API do not establish account access.
  Use `--verbose` for redacted diagnostics. Passive discovery never opens Settings.
  Safari imports require permission to read its protected profile files on
  macOS. Catalogue entries describe discovery; available data classes depend
  on the source and Browser Commander's migration support. DuckDuckGo is
  currently detection-only. Firefox imports sign-in cookies through BiDi;
  full target migration, snapshots, `--browser-pref`, and Chromium launch
  restrictions are unavailable for Firefox in the current upstream release
  and produce explicit errors.
- On macOS, `--browser-channel safari` and `--browser-channel safari-tp`
  use [Safari WebDriver](https://github.com/link-foundation/browser-commander/pull/127).
  Enable Allow Remote Automation in Safari’s Develop menu and authorize
  the corresponding `safaridriver` before use. PRM never changes these settings.
  Safari opens an isolated, visible automation window. It cannot reuse your
  normal tabs or a persistent profile. Profile imports, snapshots and
  `--keep-browser-open` are unavailable for this target. Apple Passwords
  and passkey availability depend on the OS and the automation session.
- `--browser-attach snapshot[:<profile>]` fills forms in a temporary copy of
  your own profile of the `--browser-channel` browser (default `Default`),
  which is deleted afterwards. `--browser-attach extension` drives your
  running browser through the Browser Commander extension: the CLI writes the
  unpacked extension next to the dedicated profile and explains how to load
  it from `chrome://extensions`. Neither mode can be combined with
  `--browser-profile` or `--browser-import`, and the extension mode launches
  nothing, so it also rejects `--browser-executable`, `--browser-pref`, and
  `--browser-restriction`.
- `--browser-pref <key=value>` writes a browser preference, such as
  `intl.accept_languages=en-US`, into the profile. Values are parsed as JSON
  when possible (`true`, `4`, `"text"`), dotted keys nest, and later values
  win.
- `--browser-restriction <name>` adds a launch restriction or preset from
  browser-commander's catalogue, such as `no-extensions`; an unknown name
  lists the valid ones.

Use `--no-browser` with `--execute` on a machine without a graphical browser.
The CLI runs the validation step and prints the official setup URL for opening
elsewhere.

## Supported registries

| Ecosystem               | Manifest                                      | Registry        | Validation                            | Authenticated setup                                                                             |
| ----------------------- | --------------------------------------------- | --------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------- |
| JavaScript / TypeScript | `package.json`                                | npm             | `npm pkg get ...`                     | Web-login first publish, then `npm trust github`                                                |
| Rust                    | `Cargo.toml`                                  | crates.io       | `cargo publish --dry-run`             | First publish and trusted publisher through the crates.io API with a self-revoking 1-hour token |
| Python                  | `pyproject.toml`, `setup.py`                  | PyPI            | `python -m build`                     | Pending publisher, first OIDC publish from CI                                                   |
| Go                      | `go.mod`                                      | Go module proxy | `go test ./...`                       | Version tag and proxy request; no central account                                               |
| C# / .NET               | `*.csproj`, `*.fsproj`, `*.vbproj`            | NuGet           | `dotnet pack --configuration Release` | Trusted-publishing credential                                                                   |
| Java                    | `pom.xml`, `build.gradle`, `build.gradle.kts` | Maven Central   | `mvn --batch-mode verify`             | Central namespace verification                                                                  |
| PHP                     | `composer.json`                               | Packagist       | `composer validate --strict`          | Repository submission                                                                           |
| Container image         | `Dockerfile` + Docker Hub release workflow    | Docker Hub      | Registry lookup                       | Local build/push and digest verification; recorded browser fallback                             |
| Container image         | `Dockerfile` + `ghcr.io` workflow             | GHCR            | `packages: write` check               | Job-scoped GitHub Actions publishing; local execution inside Actions                            |

The generated plan links to the registry and preserves the detected manifest,
package name, version, repository coordinates, and ordered setup steps. A
manifest marked private (`package.json`) or unpublishable (`Cargo.toml`) is
reported, and execution refuses to proceed for it.

## Registry walkthroughs

### npm trusted publishing

One command takes a package from "never published" to OIDC trusted
publishing. The only maintainer input is browser sign-in and 2FA:

```bash
package-registry-manager setup --repository /path/to/repo --registry npm --execute
```

Before running it, make sure `package.json` has the final name and is not
private, and that a GitHub Actions release workflow has `id-token: write` and
an `npm publish` step. The workflow filename, not a path, is the identity npm
records. Without `--execute` the same command prints the whole flow.

The CLI looks the package up on the registry and chooses a mode:

| Mode              | When                                                                                                   | What runs                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `bootstrap`       | the package does not exist                                                                             | sign in, first publish, attach trusted publisher                              |
| `attach`          | the package exists without trusted publishing                                                          | sign in, attach trusted publisher                                             |
| `release`         | the package exists and its manifest version is missing                                                 | publish that version through the reviewed CI workflow or existing tag process |
| `stale-version`   | the missing manifest version is older than the latest registry version                                 | review the source version                                                     |
| `unknown-version` | the exact version lookup failed or returned invalid metadata                                           | recheck registry evidence                                                     |
| `complete`        | publisher settings match and there is no missing or failed exact version check                        | run any [GitHub Pages checks](#github-pages)                                  |

Setup checks the repository, workflow filename and environment against
`npm trust list`. Explicit `--workflow` and `--environment` values take
precedence over discovery. A matching publisher already attached after a
token-first release needs no second attachment. The `trusted_publishing`
field still reports how the last version was published. If settings cannot
be read noninteractively, a verified npm release remains complete. A known
publisher mismatch requires repair.

A template name or mismatched manifest repository can block setup. A GitHub
organization name says nothing about npm account access. Before a publisher
change PRM checks the authenticated account's collaborator grants, including
team access. A denied user needs write access. If the account is unknown,
sign in and retry.

If a package defines `prepack` or `prepare`, review the scripts and their
dependencies first. Set `PRM_REVIEWED_NPM_BUILD` to the full reviewed commit
SHA for that invocation. Only a matching disposable checkout runs
`npm ci --ignore-scripts` followed by the explicit hooks. The worktree
isolates files, but scripts still run with your user permissions.

Before interactive authentication and again before a first public upload,
PRM checks release prerequisites at the checkout SHA. Follow the job links
to resolve independent test failures. You can prepare workflow permissions
and repository settings while blocked. npm needs a public package entry
before publisher registration.

To stage a new package for review with npm 12, explicitly select one name
and pin the reviewed revision. For example, after reviewing HEAD, run

```sh
PRM_NPM_STAGE=my-package PRM_NPM_ACTOR=my-npm-user \
PRM_REVIEWED_NPM_BUILD="$(git rev-parse HEAD)" \
package-registry-manager setup --registry npm --package my-package --execute
```

This creates a **public 0.0.0-stage placeholder**. The candidate stays
unpublished. PRM checks 2FA and the authenticated stage list against the
name, version, actor and archive checksum. While npm reports `validating`,
PRM repeats only the authenticated stage list, waiting 1, 2, 4, 8, 16,
then three times 30 seconds. A matching ready stage continues to publisher
setup automatically. A rejection, missing row or mismatch stops setup.

Before submission PRM saves the expected checksum under `npm-stages` in
its per-user state directory. After interruption or timeout repeat the same
command in the same checkout with the original reviewed SHA, actor, package,
version and workflow. PRM checks the login, 2FA and live stage again without
fetching, rebuilding or uploading. A receipt also prevents a second upload
if the first submission's outcome is uncertain. If npm confirms no upload
was accepted, use `--verbose` to identify the matching receipt and remove
only that file before trying a fresh submission. PRM never approves a
stage or retries failed CI.
Do not approve a failing build. Verify the selected workflow's publisher
registration and complete a successful trusted publish within two days
or recreate the registration.

A bootstrap run:

1. Validates `package.json` and checks the npm session with `npm whoami`.
2. Checks out the default branch into a temporary worktree, runs
   `npm pack --ignore-scripts`, lists every file with the packed and
   unpacked size, installs the tarball into a scratch directory, and runs
   each bin through its verified `node_modules/.bin` link with `--version`.
   Unsupported version flags fall back to `--help`. A bin that
   fails or prints nothing stops the run before anything is published, and
   so does a tarball with repository development directories (`.github/`,
   `tests/`, `test/`, `__tests__/`, `coverage/`, `experiments/`, `target/`,
   `.changeset/`, `.husky/`, `.idea/`, `.vscode/`), which a package.json
   without a `files` allowlist lets in.
3. Signs in with `npm login --auth-type=web` only when needed, right before
   publishing, so the approval links do not expire while packing. The CLI
   opens the printed login URL in the dedicated profile reused for subsequent
   approvals; the maintainer completes sign-in and 2FA if asked. It
   then checks that the account has 2FA turned on.
4. After confirmation, rechecks the archive SHA-512 digest and publishes that tarball once with
   `npm publish --auth-type=web`. npm asks for 2FA in the browser.
5. Waits for the exact public version and matching integrity. If npm returns
   `0.0.0-stage`, check status again after processing. Avoid a second publish.
6. Attaches the trusted publisher with
   `npx -y npm@^11.10 trust github <package> --repo <owner/repo> --file <workflow>`.
   If that command fails, the CLI opens the package's access page and prefills
   the trusted publisher form instead.
7. Compares npm's stored repository, workflow, environment and permissions
   with the request. Incomplete replies and browser submissions require a live
   `npm trust list --browser=false` read. Review any extra staging capability
   granted alongside direct publishing. Unexpected direct access on a staged
   workflow blocks verification. Token secrets are retained as fallback. Explicit
   `--delete-token-secrets` offers deletion only for unused credentials after
   release verification.
8. Signs npm out (only with `--sign-out`) and removes the temporary
   worktree, even when an earlier step failed, then explains that every
   later version is published by the trusted workflow.

The trusted publisher is the workflow file whose job runs `npm publish` (or
`npm`/`pnpm`/`yarn` publishing through a script), not a workflow that merely
mentions npm. When several workflows publish, `--workflow <file>` chooses
one.

### Recover a release after changing publisher settings

For a workflow with a release-capable default dispatch, `--verify-release`
follows the returned run and checks the new publication. For an existing package
with a failed or obsolete run, specify the intended new version explicitly.

```bash
package-registry-manager setup --registry npm --package @org/tool --workflow release.yml --execute --recover-release 2.0.0
```

Both CLIs use the current default branch and require a matching local workflow.
Rust also needs Node for the shared release policy. PRM checks the workflow
triggers, defaults and job conditions. It never guesses a missing release mode.
If a push is necessary, review the reported parent commit and the pending
release changes. Repeating the command with
`--allow-release-push <full-reviewed-parent-SHA>` authorizes one empty commit
using that tree and a non-force branch update. A changed parent blocks the push.

PRM correlates the run with its workflow, event, branch and SHA. It requires
a successful publishing job and fresh exact-version evidence. An existing
version or unavailable registry read blocks automatic recovery. For npm, it
also checks the upload log, trusted publisher, provenance and version commit.
Use `status --run <run-id> --wait --require-published` to recheck a completed
run after a registry delay. The local manifest can still name an older release.

For SwiftPM use the bare version. For CMake use the exact GitHub release tag.
For Go modules include the leading `v`. Marketplace and Open VSX use the
manifest's `publisher.extension` identity. These other destinations require
explicit configuration in the environment running PRM.

- Set `PRM_CONAN_REMOTE` to the named remote used by Conan 2.
- Set `PRM_VCPKG_REGISTRY` to the GitHub `owner/repository` with the port's
  version database. PRM checks the version entry and Git tree.
- Set `PRM_CHROME_WEB_STORE_ITEM` to `publishers/PUBLISHER_ID/items/EXTENSION_ID`
  and supply `PRM_CHROME_WEB_STORE_TOKEN` through a secret manager. Use a
  read-only Chrome Web Store OAuth access token. Pending submissions block
  another release.

See npm's official
[trusted publishing documentation](https://docs.npmjs.com/trusted-publishers/)
and [`npm trust`](https://docs.npmjs.com/cli/v11/commands/npm-trust).

### crates.io

crates.io only offers trusted publishing for crates that already exist, so the
first version must be published with an API token ("you'll need to publish
your first release manually", per the
[crates.io announcement](https://blog.rust-lang.org/2025/07/11/crates-io-development-update-2025-07/)).
The CLI does that through the crates.io API, so the first publish takes one
browser sign-in (or none, when the automated profile or an imported session
already has it) and one confirmation (#26):

1. It runs `cargo publish --dry-run`, then opens `https://crates.io/` in the
   automated browser. When `GET /api/v1/me` answers 200 the session is
   reused; otherwise it clicks "Log in with GitHub" and waits until it does.
   crates.io needs a verified email address to publish and to add trusted
   publishers, so a missing one stops the run with the settings link.
2. One confirmation (`--yes` pre-confirms it): create a 1-hour token limited
   to the crate with the `publish-new` and `trusted-publishing` scopes,
   publish, attach the release workflow as trusted publisher, and revoke the
   token.
3. The token is created with `PUT /api/v1/me/tokens` from inside the
   crates.io page, so the session cookie authenticates it and the token never
   reaches the DOM, the terminal, the clipboard, or
   `~/.cargo/credentials.toml`.
4. `cargo publish` runs once from a temporary worktree of the default branch
   with `CARGO_REGISTRY_TOKEN` set only in that child process; there is no
   `cargo login` or `cargo logout`.
5. After the registry shows the version, the token attaches the trusted
   publisher with `POST /api/v1/trusted_publishing/github_configs`. Should
   that fail, the crate's trusted publisher form opens instead.
6. Whatever happened before, the token revokes itself with
   `DELETE /api/v1/tokens/current`, and the run fails while crates.io still
   accepts it.

Leftover `CARGO_TOKEN`/`CARGO_REGISTRY_TOKEN` repository secrets are deleted
after confirmation, and the crates.io sign-in the run brought into the
automated profile is kept for the next run; `--sign-out` removes it. An existing
crate only gets the trusted publisher. `--manual` keeps the previous
checklist: create the token in the form, let `cargo login` read it, revoke it
by hand, and fill the trusted publisher form. See the Cargo
[publishing reference](https://doc.rust-lang.org/cargo/reference/publishing.html).

### PyPI

PyPI needs no upload from the maintainer's machine. For a project that does
not exist yet, the CLI opens the account's pending publisher form, dispatches
the release workflow with `gh workflow run`, and waits until CI has published
the first version through OIDC. For an existing project it opens the project's
publishing settings instead. It runs `python -m build` first as a local check.
The local check reads `project.requires-python`, probes `python`, `python3`
and versioned `python3.<minor>` executables on `PATH`, and chooses a compatible
stable interpreter. For example, `>=3.13` chooses `python3.13` when the default
is 3.12. If none matches, setup stops with an installation hint. Compound
constraints, exclusions, compatible releases and equality wildcards are
supported; unsupported version syntax is treated as incompatible.
See [PyPI trusted publishers](https://docs.pypi.org/trusted-publishers/).

### Docker Hub

A `Dockerfile` or `Containerfile` and a Docker Hub release workflow produce a
`docker-hub` package using the existing image detection. Both CLIs report the
selected publishing path per package before execution. `auto` prefers the local
Docker CLI when `docker info` can reach its daemon, then the workflow's Docker
Hub OIDC connection when one is declared, and finally the browser flow:

```bash
package-registry-manager --repository . setup --registry docker-hub \
  --container-tag 1.2.3 --container-latest --execute
```

The local flow confirms publishing, runs `docker login --password-stdin`, builds
using the detected Dockerfile and repository root as the default context, pushes
the requested tag, and compares Docker's pushed digest with the remote manifest
using `docker buildx imagetools inspect`. Install the Docker Buildx plugin for
verification. `--container-context DIR` changes the repository-relative build
context. `--container-tag` defaults to the detected version or `latest`;
`--container-latest` explicitly adds the `latest` alias to a versioned publish.
No alias is added without that option, so prereleases do not replace it by default.
Commands and output are shown; the login username is masked in logs, and the
password or token is redacted and passed through stdin rather than argv.
The output buffer retains only a bounded tail while streaming command output.
Check out a branch before publishing it locally; combining local publishing with
`--ref` is rejected so the CLI cannot build a different checkout by accident.

Docker Hub supports GitHub OIDC connections for pushes. When the publish job
sets `DOCKERHUB_OIDC_CONNECTIONID` and grants `id-token: write`,
`docker/login-action` 4.5.0 or newer exchanges the job identity for a
short-lived Docker Hub token and uses `DOCKERHUB_USERNAME` as the organization
namespace. The CLI detects the connection, reports
`oidc-with-token-fallback` when a token secret remains, and allows
`--container-path oidc` on Docker Hub. A Docker Hub OIDC connection requires a
Docker organization on a supported plan; personal accounts and unsupported
plans still need the token fallback. Local publishing uses
`DOCKERHUB_USERNAME` with `DOCKERHUB_TOKEN`, or the existing Docker
`config.json` auth entry, registry-specific `credHelpers`, or `credsStore`.
The username is the account that owns the credential, which can differ from
the image's organization namespace. GitHub secrets cannot be read back and are
never used as a credential store for local publishing.

`--container-path web`, unavailable Docker access, a declined local publish,
or absent credentials enters the browser sign-in, repository creation/verification,
and push-guidance flow. Each acknowledged step is recorded in a reusable,
credential-free JSON file under the ignored
`.package-registry-manager/container-flows/` directory. Docker Hub's web UI
cannot upload an image; it guides publication from another Docker-capable
machine or CI. These walkthroughs report `incomplete` until a CLI run verifies
publication. Authentication, build, push, and digest failures are reported
without switching paths after a potentially partial publication.

Use `--manual` to retain the previous Docker Hub CI-credential setup: repository
creation, `DOCKERHUB_IMAGE` and `DOCKERHUB_USERNAME` variables, and scoped token
management through gh-manager. When the workflow declares an OIDC connection,
the plan first guides creating the connection and storing
`DOCKERHUB_OIDC_CONNECTIONID`, then keeps the token only as fallback.

### GitHub Container Registry

GHCR defaults to `--container-path oidc`, the trusted workflow route. Its
walkthrough uses `docker/login-action` with `registry: ghcr.io`,
`username: ${{ github.actor }}`, `password: ${{ secrets.GITHUB_TOKEN }}`, and
`permissions: packages: write`. `GITHUB_TOKEN` is a job-scoped GitHub credential,
not an OIDC token exchange; no long-lived registry PAT is provisioned. The flow
records the workflow guidance and leaves publication unverified until a CLI
verifies a push. Local GHCR publishing can be explicitly selected with
`--container-path local` inside GitHub Actions, where `GITHUB_ACTIONS=true`,
`GITHUB_ACTOR`, and `GITHUB_TOKEN` supply that ephemeral credential. Outside
Actions it falls back to browser guidance rather than using a persistent PAT.
`--manual` preserves the previous permission and package-linking walkthrough.

### Go modules

Go has no central package-owner account to configure. The CLI runs the module
tests and links to the official publication flow: commit the module, push a
semantic-version tag (including a subdirectory prefix for modules in a
monorepo), then request that version through `proxy.golang.org`. See
[Publishing a module](https://go.dev/ref/mod#publishing-a-module).

### NuGet

Configure the explicit NuGet login profile, package owner, exact IDs and push
operation in `.package-registry-manager.json`. Setup discovers the policy in a
dedicated authenticated browser, verifies the active saved state, and ensures
the effective `NUGET_USER` Actions variable through gh-manager. The policy uses
the actual nested NuGet publishing workflow; CI discovery and retries retain
the caller filename. Saved scope labels are normalized through the official
page controls independently of unsaved edits. Setup checks policies in server
creation order, detects older identity matches shadowing renamed package scopes,
and repairs the original policy in place without changing its owner or GitHub
identity. First publication needs explicitly configured `package:push` permission
and the exact new package ID; the saved policy is reloaded before CI retry. It never registers
template placeholders or broadens a policy to work around an incompatible probe.

For a repository with multiple publishing workflows, use one signed-in profile
and list the reviewed identities in `nuget.policies`. Each entry can override
`package_owner` and `operations`. Use the exact environment when one is present.
If discovery offers multiple eligible owners, choose one explicitly and resume
setup in the same browser profile. For example, Memory uses these scopes.

```json
{
  "nuget": {
    "username": "yourNuGetProfile",
    "package_owner": "LinksPlatform",
    "operations": ["package:pushversion"],
    "policies": [
      { "workflow": "csharp.yml", "package_ids": ["Platform.Memory"] },
      { "workflow": "deploy-cpp.yml", "package_ids": ["Platform.Memory.TemplateLibrary"] },
      { "workflow": "prepare-release.yml", "package_ids": ["Platform.Memory", "Platform.Memory.TemplateLibrary"] }
    ]
  }
}
```

Status follows local reusable workflows and composite actions. Inspect
`nuget_logins` and `nuget_preflight` before approval. With
`oidc-or-static-key`, an unset user selects the static key. A rejected OIDC
exchange can still stop publication. A successful exchange leaves push
permission untested. If PackageVerify fails, review the workflow gate and
keep the exact publisher, artifact, download and consumer checks. Avoid
widening credentials or repeating the unchanged probe. For Memory,
`waiting=true` and new fragments may enqueue additional releases.

If GitHub reads remain unavailable after retries, use `status --run ID --wait`
to follow the same run. If a dispatch response was lost, first locate the run
for the reviewed revision in Actions. Do not dispatch again.

Generated CI uses official `NuGet/login` first and retains an existing provided
fallback (`NUGET_TOKEN`, `NUGET_API_KEY` or the workflow's custom name). Only an
unavailable/rejected trusted path can select fallback. Authentication retries
reuse the same validated package; actual push, exact public download and consumer
checks remain required. Setup itself does not upload NuGet artifacts.
See [configuration and verification requirements](docs/issue-73-requirements.md)
and [NuGet trusted publishing](https://learn.microsoft.com/nuget/nuget-org/trusted-publishing).

### Maven Central

Setup checks both artifact metadata and the exact version's POM. Each read
gets up to four attempts for transient failures. Two 404s select `bootstrap`
and keep the validation and Central setup steps. If a read still fails,
`registry_state_reason` identifies the lookup and the error. An unknown
exact version still requires a manual recheck.

Setup reads namespace ownership from the signed-in Central Portal, including
namespaces with no public release. With authorization it registers a GitHub
namespace, creates the exact temporary public proof repository and submits the
challenge. A local cleanup obligation survives interruptions; unavailable delete
permission leaves cleanup pending without changing token scopes. Optional
`central.account` (the portal account ID) and `central.organization` in
`.package-registry-manager.json` constrain the authenticated identity.

Signing setup uses installed GnuPG and isolated temporary keyrings. Prefer an
existing key by configuring `central.signing.fingerprint` (optionally `key_home`)
or `private_key_file`, plus `passphrase_env` naming an environment variable.
Private material stays out of JSON configuration. For an explicitly authorized
first release with no existing signing settings, generation can instead use:

```json
{
  "central": {
    "signing": {
      "generate": true,
      "identity": "Central acme/library <publishing@acme.example>"
    }
  }
}
```

Replace the identity with your repository's `owner/name` and contact address.
Generation creates an RSA4096 primary signing key expiring in one year. Setup
checks a detached signature, propagates only the public key, independently
retrieves its fingerprint and verifies the signature in a separate keyring.
Supported `keyserver` values are `hkps://keyserver.ubuntu.com` (default) and
`hkps://keys.openpgp.org`; verification remains incomplete until readback succeeds.
The encrypted signing pair and its actual expiry go through gh-manager. A
nonsecret `CENTRAL_SIGNING_PROOF` variable binds the public proof to the secret
metadata, allowing a second run to reuse verified settings. Existing unreadable
encrypted keys are never silently replaced with newly generated ones.

Central token setup records the server's actual expiry and token name when
available. Both secret names get nonsecret `<NAME>_EXPIRES_AT` variables so
health checks can warn before expiration. Existing pairs are retained; absent
lifetime evidence stays unknown instead of assuming validity or guessing dates.

For an authorized replacement, set `PRM_REPLACE_CENTRAL_PAIR=owner/repo`
for that run. PRM checks account and namespace, selects six months and
submits once. If interrupted, reconcile the existing token and any partial
secret writes before generating another pair. Verify the consuming release.

Public Gradle verification traverses the exact version's metadata, platform
redirects and referenced files, including root-component identities in platform
metadata. Results distinguish an unpublished root POM, absent root module
metadata, partial platform delivery, malformed metadata and transport failures.
Configuration, deployment, public hashes/signatures, consumers and GitHub release
checks remain separate evidence. Setup does not re-upload immutable artifacts.
See the [Central Portal publishing guide](https://central.sonatype.org/publish/publish-portal-guide/)
and the [complete requirement and verification inventory](docs/issue-86-requirements.md).

### Packagist

Both CLIs validate the canonical root `composer.json` once and inspect the
registered package's repository before submitting an absent package. The browser
reuses its persistent sign-in and approved GitHub authorization; a stale OAuth
callback starts a fresh login in that same profile. Authentication, account
registration and unapproved grants pause for the user when required.

Setup reads the **Safe API token** from the authenticated profile in memory,
stores the selected username/token secrets encrypted through gh-manager, reads
presence back and independently tests Bearer-authenticated update acceptance.
The main token is read only for initial package submission and is never stored.
GitHub hook setup preserves unrelated hooks, repairs the Packagist hook when
needed, and verifies active JSON push settings and a fresh test delivery.

After configuration is verified, only failed publisher/dependent audit jobs with
causal log evidence are resumed. Registration and HTTP 202 queue acceptance do
not establish publication: exact stable version, source SHA, isolated Composer
installation and matching GitHub release remain separate gates. Delayed indexing,
failed consumers and unreadable state keep setup incomplete. No tags or published
packages are renamed, moved or re-uploaded.

The Rust CLI embeds the same Packagist engine as the JS CLI and uses its native
Browser Commander session through a private stdin protocol. Node/npm are required
for the existing pinned gh-manager dependency. Both published distributions ship
the engine; regression tests verify identical sources and installed-manager
sealed-box encryption. See the [Packagist API](https://packagist.org/apidoc),
[GitHub update integration](https://packagist.org/about#how-to-update-packages),
and [verification inventory](docs/issue-88-requirements.md).

## Configuration

Run account inspection in either CLI with a checkpoint directory:

```sh
package-registry-manager inspect --org link-foundation --scan-checkpoint .prm-scan --format json
```

Use the same directory and options to resume. The CLI checks the current
default-branch commit and reuses completed results for the same commit.
Incomplete repositories and changed commits are inspected again. Use a new
directory or omit the flag to refresh registry evidence on an unchanged commit.
Checkpoints also support `inspect --user`.

The CLI reports repository progress and GitHub rate-limit waits on stderr.
`skipped_archived` lists archived repositories excluded from account inspection.
If GitHub truncates a tree, the CLI indexes a shallow Git fetch without blobs
or a working tree. Each repository has a shared budget of 256 distinct blobs,
1,000 paths, 1 MiB per file, and 16 MiB of file contents. A repository with
unreadable or omitted files has `status: "incomplete"` and retains the
packages discovered within those limits. Normal scans skip manifest reads under
paths such as `experiments/` when local discovery would exclude those manifests.
Explicit publish entries in `.package-registry-manager.json` still participate,
and `--verbose` includes the excluded paths in the scan budget.

While repositories still use a legacy crates.io secret, explicitly rotate it:

```sh
package-registry-manager setup --org link-foundation --registry crates-io --rotate-token CARGO_TOKEN
package-registry-manager setup --org link-foundation --registry crates-io --rotate-token CARGO_TOKEN --execute --browser-import auto
package-registry-manager inspect --org link-foundation --token-expiry-days 7
```

Rotation matches the private crates.io token inventory by name and creation time
against GitHub's secret `updated_at`. Ambiguous matches stop before creating a
token; set `tokens.crates-io.token_id` in `.package-registry-manager.json` to choose
the known ID. The replacement preserves endpoint and crate scopes, expires after
30 days (`tokens.crates-io.expiry_days`, 1–90), and is stored through gh-manager
with `CARGO_TOKEN_EXPIRES_AT`. Organization storage preserves visibility and
selected grants; repository fallback and existing repository overrides receive
the replacement too. Every discovered consumer, including readers without a
publishable manifest, must pass CI verification before
the old token is revoked. Failed or inconclusive verification retains both
credentials, and incomplete account scans block rotation.

The command lists consumers to migrate to trusted publishing. Ordinary crates.io
setup still uses trusted publishing. Scripted publishing and local reusable
workflow callers are detected during account scans. Expiry inspection opens the
dedicated crates.io browser session and reports expired tokens and those expiring
within the inclusive N-day window; it requires online account scope. The default
scan uses public registry metadata and does not open this private inventory.

Migrate existing crates.io, npm or PyPI publishing with the same reviewed setup:

```sh
package-registry-manager setup --org link-foundation --registry crates-io --migrate
package-registry-manager setup --org link-foundation --registry crates-io --migrate --execute --browser-import auto
```

The first execution proposes a draft PR converting existing publishing jobs and
local reusable callers. Each pipeline tries OIDC first and retains token fallback.
crates.io uses the pinned auth action with `continue-on-error: true`; consumers
read its token output, then `CARGO_REGISTRY_TOKEN` or `CARGO_TOKEN`. npm first
publishes with npm 11 and empty token variables, and retries with token credentials
only if that attempt fails. PyPI uses the publishing action first with OIDC,
then with a token password if needed. Inspection reports
`oidc-with-token-fallback` as the desired policy and flags missing OIDC/fallback.

Conversion preserves release commands, conditions, environments, caller secret
mappings and `secrets: inherit`, and makes reusable fallback inputs optional.
Inline Cargo token arguments, command substitutions, referenced scripts that
build publish commands, token preflights and mixed authentication are supported.
Authentication precedes the first consumer, with a separate auth step for each
condition. Existing variable gates on the old auth action are replaced by an
OIDC attempt on every publishing path. `--migrate` selects every matching crate
without requiring `--package`, converts shared jobs once and registers each crate.
Inline environment mappings and complex Twine commands still require expansion.

Preview uses the inspected working tree. Execution explains that it recomputes
from the latest default branch; changed proposals are displayed before approval.
Review and merge the draft PR, then rerun `--migrate --execute` to register trust
using the top-level caller filename and the publishing callee's environment.
After a real OIDC release at the default-branch head, the command reports retained
fallback tokens and expiry metadata. Existing token rotation remains available.

Deletion requires `--delete-token-secrets` and proof that no workflow consumes
the secret, plus verified OIDC publication. Organization deletion additionally
checks every repository, including archived repositories and forks. Incomplete
scans, dynamic secret references and branch changes retain the credentials.
Normal migration continues for clean repositories and lists skipped failures.

Public crates.io scans use one shared request queue (at most one start per second)
and retry HTTP 403/429 with backoff and `Retry-After`. Failed existence checks stay
unknown with HTTP evidence. Owner-only publisher settings are verified in the
signed-in setup session, independently of public existence and provenance.
Saved crates.io sessions run API tasks headlessly in one shared batch browser;
sign-in or approval escalates to a visible window when needed.

The CLIs intentionally use the same options and JSON schema:

| Option                                                  | Purpose                                                                                                                                                                                          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--repository <path>`                                   | Inspect only this repository; online commands otherwise prefer organization/user scope                                                                                                           |
| `--format text\|json`                                   | Human or machine-readable output                                                                                                                                                                 |
| `--verbose`                                             | Enable command and browser tracing                                                                                                                                                               |
| `--registry <name>`                                     | Restrict `plan`, or select exactly one registry for `setup`                                                                                                                                      |
| `--rotate-token <secret>`                               | Explicitly replace an existing crates.io token during `setup --registry crates-io`                                                                                                               |
| `--migrate`                                             | Convert to OIDC first with token fallback, register trust, and verify publication                                                                                                                |
| `--delete-token-secrets`                                | Opt in to deletion of unused tokens after verified OIDC publication                                                                                                                              |
| `--token-expiry-days <N>`                               | Read private crates.io token expiry during an online account scan (0–365 days)                                                                                                                   |
| `--scan-checkpoint <directory>`                         | Save and resume completed results for `inspect --org` or `inspect --user`                                                                                                                        |
| `--package <name>`                                      | Plan only this package, or select it for `setup` when a registry has several                                                                                                                     |
| `--offline`                                             | Skip the public registry lookups; unknown state keeps every conditional step                                                                                                                     |
| `--dry-run`                                             | Print the whole setup flow without running it; the default                                                                                                                                       |
| `--execute`                                             | Run the setup flow and open the browser                                                                                                                                                          |
| `--verify-release`                                      | Also dispatch and watch the release workflow and confirm provenance                                                                                                                              |
| `--yes`                                                 | Pre-confirm publishing, secret changes, and form submission; requires `--execute`                                                                                                                |
| `--no-browser`                                          | Print the setup URL after validation; requires `--execute`                                                                                                                                       |
| `--browser <default\|automated>`                        | Select the browser for web-auth links; npm always reuses the automation profile unless `--open-with` is set                                                                                      |
| `--browser-channel <name>`                              | Choose an installed launchable browser or alias from Browser Commander's catalogue; `--help` lists launchable channels (default: `chrome`)                                                       |
| `--browser-executable <path>`                           | Launch this browser executable instead of the channel's                                                                                                                                          |
| `--browser-profile <path>`                              | Choose the dedicated automation profile used to fill forms (default: per-user state directory)                                                                                                   |
| `--browser-import <browser>[:<profile>]\|default\|auto` | Import from any browser id in Browser Commander's catalogue; `default` selects the system default browser and `auto` discovers a registry sign-in                                                |
| `--browser-import-scope <full\|domains>`                | Import the whole profile or only registry-domain cookies (default: `full` for a named browser, `domains` otherwise)                      |
| `--browser-attach snapshot[:<profile>]\|extension`      | Fill forms in a temporary copy of your profile, or in your running browser through the Browser Commander extension                                                                               |
| `--browser-pref <key=value>`                            | Set a preference in the automated profile; may be repeated                                                                                                                                       |
| `--browser-restriction <name>`                          | Add a launch restriction or preset, such as `no-extensions`; may be repeated                                                                                                                     |
| `--open-with <app>`                                     | Open sign-in and approval URLs with this browser application instead of the default browser                                                                                                      |
| `--manual`                                              | crates.io: create, use, and revoke the first-publish token by hand instead of through the crates.io API                                                                                          |
| `--sign-out`                                            | At the end of setup, run `npm logout` for the npm session the run signed in and remove the crates.io sign-in it brought into the automated profile; without it the next run reuses both sessions |
| `--workflow <file>`                                     | Trusted-publisher workflow in `.github/workflows`, when detection finds several or the wrong one                                                                                                 |
| `--environment <name>`                                  | GitHub environment of the trusted publisher                                                                                                                                                      |

Registry aliases such as `cargo`, `python`, `go`, `dotnet`, `maven`, and
`composer`, `docker`, and `ghcr-io` are accepted. Canonical JSON values are
`npm`, `crates-io`, `pypi`, `go-modules`, `nuget`, `maven-central`,
`packagist`, `docker-hub`, and `ghcr`.

Registry lookups use `https://registry.npmjs.org`, `https://crates.io/api/v1`,
`https://pypi.org`, `https://hub.docker.com/v2`, NuGet, RubyGems and JSR metadata APIs. Point them at a mirror or
a test server with `PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY`,
`PACKAGE_REGISTRY_MANAGER_CRATES_IO_API`, `PACKAGE_REGISTRY_MANAGER_PYPI_API`,
`PACKAGE_REGISTRY_MANAGER_DOCKER_HUB_API`, `PACKAGE_REGISTRY_MANAGER_NUGET_API`,
`PACKAGE_REGISTRY_MANAGER_RUBYGEMS_API`, and `PACKAGE_REGISTRY_MANAGER_JSR_API`.

The repository coordinates come from `.git/config`. The trusted-publisher
workflow is the one whose job actually publishes the package (see
[npm trusted publishing](#npm-trusted-publishing)); `--workflow` overrides it.
Missing metadata is never invented: npm execution reports exactly which
repository identity is absent.

Manifests inside `tests`, `test`, `fixtures`, `__fixtures__`, `__tests__`, or
`examples` directories are skipped unless a workflow mentions their directory,
so test fixtures are never planned as packages. List more paths to skip as
glob patterns (`*`, `**`, `?`) relative to the repository root in an `ignore`
array of `.package-registry-manager.json`:

```json
{ "ignore": ["experiments/**", "packages/internal-*"] }
```

With `--verbose`, the inspection lists every skipped manifest and its reason
under `skipped`.

### GitHub Pages

When a workflow deploys with `actions/configure-pages`,
`actions/upload-pages-artifact`, or `actions/deploy-pages`, repository-wide
plans include the following checks even for complete packages. Plans scoped
by registry or package include them only for the deployment workflow.

1. `check-pages` reads the site with `gh api repos/{owner}/{repo}/pages`.
2. `enable-pages` runs only when Pages is not enabled (the API answers 404,
   which makes the deployment fail with "Get Pages site failed ... Not
   Found"). After a confirmation it creates the site with GitHub Actions as its
   source: `gh api -X POST repos/{owner}/{repo}/pages -f build_type=workflow`.
3. `use-pages-workflow` runs only when Pages builds from a branch. After a
   confirmation it switches the source with the same request as `PUT`.

Both changes need repository administrator rights. When `gh` is refused, the
tool prints a warning with the `https://github.com/{owner}/{repo}/settings/pages`
link instead of failing, so the source can be set by hand.

## Architecture

The independently publishable implementations follow the same polyglot layout
as command-stream and the other maintained multi-language repositories:

| Path                 | Purpose                                                     |
| -------------------- | ----------------------------------------------------------- |
| `rust/`              | Rust crate, tests, examples, changelog, and release helpers |
| `js/`                | npm package, tests, changelog, and JavaScript checks        |
| `tests/fixtures/`    | Shared cross-language contract fixtures                     |
| `.github/workflows/` | Repository-level CI, release, security, and policy gates    |

Both implementations expose discovery, plan, browser-script, and execution
modules and validate the same polyglot fixture.

The [template-alignment audit](docs/ci-cd/template-alignment.md) records which
Rust and JavaScript CI/CD practices are adopted, adapted, or intentionally not
applicable to this Node CLI and Rust crate.

Rust uses [lino-arguments](https://github.com/link-foundation/lino-arguments)
for CLI configuration. Both implementations use command-stream for argument-
preserving process execution, including the `open`, `xdg-open`, and Windows
URL-handler calls behind browser-commander's `openInUserBrowser`, and
browser-commander for the visible authenticated browser: `launchRealBrowser`,
`migrateProfile`, and `attachUserBrowser`. Those focused integrations follow the formal-ai associative stack
without coupling registry metadata to unrelated components.

```text
repository files
    -> manifest discovery
    -> normalized inspection JSON
    -> public registry lookup (package, exact version, trusted publishing)
    -> setup and release plans
    -> exact-argv commands (opt in)
    -> web login and npm approvals in a shared dedicated profile (opt in)
    -> publisher form polling, filling and submission
    -> confirmed first publish, trust attachment, and secret changes
    -> sign-out and temporary worktree cleanup
```

## Development

Run all local checks:

```bash
cargo fmt --all --manifest-path rust/Cargo.toml -- --check
cargo clippy --manifest-path rust/Cargo.toml --all-targets --all-features
cargo test --manifest-path rust/Cargo.toml --all-targets

cd js
npm ci
npm run check
npm test
```

The fixture in `tests/fixtures/polyglot` is shared by both suites. It is the
minimum reproducible example for every registry detector. The fake `npm`,
`npx`, `git`, and `gh` tools in `tests/fixtures/fake-tools` and a local mock
registry let both suites run the whole npm bootstrap without credentials or
network access, and assert the exact argument vectors. Browser tests exercise
the generated prefill program; a maintainer performs the final authenticated
browser verification.

A smoke test launches the automated profile in an installed Chrome and
compares it with a browser started by hand through browser-commander's
`measureParity`: `navigator.webdriver` must be `false` and the command line
must carry no extra switches. It needs a display, so it only runs on request:

```bash
PRM_BROWSER_SMOKE=1 xvfb-run -a node --test js/test/browser-parity.test.mjs js/test/publisher-dom.test.mjs
PRM_BROWSER_SMOKE=1 xvfb-run -a cargo test --manifest-path rust/Cargo.toml --test integration browser_
```

`node scripts/check-upstream-dependencies.mjs` fails when `js/package.json` or
`rust/Cargo.toml` requires an older browser-commander, command-stream, or
lino-arguments than the latest release. A 0.x caret never reaches the next
minor release, so CI runs this check daily and Dependabot proposes the bump.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md), add or update
a reproducing fixture and automated test, run both language suites, and include
a changelog fragment for user-facing changes.

## License

[Unlicense](LICENSE) — this software is released into the public domain.

### Reviewing npm bootstrap builds

Both CLIs stop before packing a package with a prepack or prepare script.
Review those scripts and the locked dependencies at the selected revision.
For a trusted build, set `PRM_REVIEWED_NPM_BUILD` to that full Git commit SHA
for one setup invocation. PRM checks HEAD in the disposable worktree, runs
`npm ci --ignore-scripts`, then explicitly runs the reviewed prepack and
prepare hooks. These commands run with your account permissions. A worktree
isolates checkout files but provides no process sandbox. Packing and installation
still disable lifecycle scripts. PRM checks the exported files, including wildcard
targets, and compares the archive SHA-512 again before upload.

### Choosing a sign-in account

For a machine without the required local SDK, use
`setup --registry nuget --package NAME --publisher-only --execute` to reconcile
the policy and effective `NUGET_USER` alone. This skips local builds, release
dispatch, public consumer verification and fallback secret changes. A temporary
policy still needs a successful publication before the window expires.

An ambiguous GitHub account or automatic browser import pauses the command
with exit status 4. Read the numbered `choices` in the `selection_required`
JSON result. Ask the operator to choose, then prefix the **same command**
with `PRM_GITHUB_CHOICE=<reference>` for GitHub or
`PRM_SIGN_IN_CHOICE=<reference>` for a browser profile. Keep the first prefix
if both choices are needed. Cancel by stopping. Neither `--yes` nor
`--browser-import auto` selects among accounts. References expire in five
minutes and are bound to the command, repository and available choices.
Browser profile references also depend on the selected GitHub actor.
If a selected session fails verification, choose explicitly from any remaining
profiles. Unlock unavailable providers before repeating discovery.

An explicit GitHub token already selects an actor. Otherwise PRM verifies the
chosen actor through gh for this process without switching the global account.
Registry identities and package owners are independent. For credentials that
cannot be enumerated, choose the account in the browser or OS AutoFill or
passkey picker. An installed browser does not prove a credential is available.
