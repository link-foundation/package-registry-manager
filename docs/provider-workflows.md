# Provider accounts, Conan and release verification

The Rust and JavaScript commands share the provider engine and return the
same JSON fields. These operations use Node.js 26.14 or newer. The Rust
distribution includes the engine and uses npx to run the pinned gh-manager
for online GitHub operations. An offline scan needs no GitHub account.
Use a checkout you trust before allowing a build to execute project code.

## Inspect without changing a provider

```sh
package-registry-manager status --capabilities --offline --format json
package-registry-manager status --capabilities --verify-publishers --format json
package-registry-manager status --no-browser --ci-health --verify-release --require-published --format json
```

The first command shows the provider, identity authority and distribution
mechanism for each registry. Every step reports who handles it and one of
`verified`, `unknown`, `blocked`, `unsupported` or `not-applicable`. For example,
Go modules and Swift packages use Git tags and skip registry registration.
Use `--registry NAME` to narrow the report. Online checks compare the selected
workflow jobs, environment and permissions on the default branch with local
intent. Existing registry settings readers supply ownership and publisher
evidence where available. Missing access leaves the result unknown.
Review the suggested direction of repair before using normal registry setup.
For trusted publishing, match the repository, workflow and environment at the
registry and grant the publishing job `id-token: write`. For token mechanisms,
grant only the required package or namespace access.

`--ci-health` reports the default branch SHA, tip checks, recent workflow
SHAs, failing and skipped jobs, and PR inventory separately. Check `limited`
when reviewing a busy repository. A missing Audit credential cannot establish
whether a vulnerability exists. `--require-published` evaluates publication.

`--verify-release` requests targeted NuGet job logs and verifies the public
archive with Python 3. The Memory release protocol also permits a chain of
tagged bot release commits for C++ and C# on the first-parent path. Unknown
protocols require the current SHA. Check `release_evidence.artifact` for
the trigger SHA, head SHA and run attempt. The authentication method used
for that upload and today's publisher policy are separate fields.
Run `node examples/issue-284/memory.mjs` after installing the JS dependencies
to repeat the read-only check against Memory. It needs GitHub log access.

## Check or resume an account

```sh
package-registry-manager setup --registry npm --onboard --dry-run --offline
package-registry-manager setup --registry npm --onboard --execute --yes
```

Use `--no-browser` for a native session check. npm and GHCR can use the
existing npm and GitHub clients. Other providers can use a dedicated
browser-commander profile. Use its password manager or a passkey in the
browser. PRM never asks you to copy a password to the command line.
When several accounts qualify, repeat the command with the returned
`--account REFERENCE` or `--github-account REFERENCE`. A changed set of
accounts can invalidate a selection. If the browser presents another
account list, use the latest reference. It preserves the earlier choice.
A signed-in session alone does not confirm an email address.

Add `--register` only to authorize signup. Set `PRM_IDENTITY_FILE` to an
absolute path outside the checkout. Use a private, user-owned JSON file
(mode 0600 on Unix). Each registry entry may contain one approved identity
or an array. The following example uses placeholders.

```json
{
  "npm": {"username": "APPROVED_LOGIN", "email": "APPROVED_EMAIL"},
  "conan": {"email": "APPROVED_EMAIL", "login": "https://registry.example/login", "signup": "https://registry.example/signup"},
  "conan-audit": {"email": "APPROVED_EMAIL", "firstName": "FIRST", "lastName": "LAST", "country": "APPROVED_FORM_LABEL"}
}
```

Enter only fields you approve. Use the provider's page for consent, account
creation, verification and MFA. The browser waits for the user to unlock the
screen and for observable confirmation. Repeat the same command after an
interruption. Pending markers under `PRM_STATE_DIR` (default
`~/.local/state/package-registry-manager`) prevent another signup attempt.
Unrecognized pages and unverified access remain blocked.

## Conan Audit

See [the JFrog and Conan guide](issue-294/README.md) for read-only discovery, GitHub OIDC, private Audit, role-specific permissions and the opt-in live tests.

```sh
package-registry-manager status --repository tests/fixtures/conan-consumer --registry conan --offline --format json
package-registry-manager setup --registry conan --audit-provider conancenter --dry-run --offline
package-registry-manager setup --registry conan --audit-provider conancenter --register --execute --yes
```

The fixture demonstrates a dependency-only project. The last command is
for your own checkout. Use Conan 2 with Audit support. The scan identifies
each provider without creating credentials. Execution checks the default
branch job and effective GitHub secret, including inherited metadata.
Use `--environment NAME` only for a job that uses that environment. The
default write scope is the repository. PRM checks the environment on the
actual job before using a repository or organization secret. A scan that
passed on an older commit reports `stale-revision` with its original SHA.
Run `node examples/issue-284/audit.mjs` with GitHub log access to inspect
the Memory audit without changing any credentials or running a scan.

For an existing token, supply the provider-specific environment variable
(e.g. `CONAN_AUDIT_PROVIDER_TOKEN_CONANCENTER`) from a secure store. For
[registration](https://conan.io/audit/register), install Python keyring
with Secret Service, macOS Keychain or Windows Credential Manager.
Review the form yourself and open the confirmation link in the same tab.
A one-time token is staged in the system vault until verified delivery.
Use `--recover-audit` for the official recovery form and `--replace-audit`
to explicitly replace an existing secret. Revoke superseded credentials
through the issuer when available. No token belongs in the identity file.

The provider checks the local lockfiles including build requirements.
A probe without a lockfile establishes activation only. A local scan result
identifies its source. A retry requires a matching SHA, failed attempt and
isolated leaf Audit job. A queued retry remains pending until a subsequent
check verifies it. The command never retries a release.

## Conan package publication

```sh
package-registry-manager setup --repository examples/issue-284/recipe --registry conan --publish-conan --dry-run --offline
package-registry-manager setup --registry conan --publish-conan --conan-remote NAME --execute --yes
```

Configure a TLS-verified native Conan remote and a build profile first.
Select the recipe with `--package NAME` if needed. The URL must agree with
`CONAN_REMOTE_URL` and any repository configuration. A GitHub cache archive
alone carries no publication evidence. Use native authentication or supply
`CONAN_LOGIN_USERNAME` and `CONAN_PASSWORD` from a credential manager.
An administrator may need to provision the account. Use `--register` with
approved login and signup URLs for self-service remotes.

New uploads require positive write evidence. The Artifactory adapter checks
user and group grants on the specific deployment paths. Missing metadata
leaves access unknown. Local verification and trusted automation are reported separately. For an existing reviewed upload workflow,
`--configure-conan` allows PRM to supply missing URL and credential settings
through gh-manager. The recipe must include a test_package. A repeat checks
the exact recipe revision, package ID and binary revision before uploading,
then verifies them again with a clean consumer cache.

ConanCenter takes contributions through conan-center-index. In a clean fork
checkout, specify `--conan-contribution BRANCH` and select the native
ConanCenter remote. For a recipe without a fixed version set
`PRM_CONAN_VERSION` to the exact version. The branch must already be pushed.
A proposed recipe stays pending while upstream review and publication are
outstanding.
