# Checking npm, Conan and JFrog integrations

These checks cover [issue 294](https://github.com/link-foundation/package-registry-manager/issues/294). Both distributions use the same provider engine. Rust supplies workflow documents through its YAML parser for offline commands. The engine needs Node.js 26.14 or newer. Discovery reads manifests, lockfiles, workflows and referenced scripts without executing repository code.

## Reproduce without credentials

From the root of this repository, use the installed executable or replace `package-registry-manager` with `node js/src/cli.mjs` after installing JavaScript dependencies.

```sh
package-registry-manager --repository tests/fixtures/memory-conan --offline --format json inspect
package-registry-manager --repository tests/fixtures/memory-conan --offline --format json plan --registry conan
package-registry-manager --repository tests/fixtures/memory-conan --offline --format json setup --registry conan --audit-provider conancenter
package-registry-manager --repository tests/fixtures/memory-conan --offline --format json status --registry conan
```

In 0.33.5 the repository appeared to be a dependency consumer and two workflows appeared to use Audit. The fixture reproduces the workflow, scripts and lockfile from [Memory at d816238](https://github.com/linksplatform/Memory/tree/d816238b3c641ccad160fc9465af2da06ac66344). Look for `release-cache`, `cache_archive`, `cache_restore`, `cache_integrity` and `remote_upload: false`. The external checkout identifies `linksplatform/conan-center-index`, `recipes/platform.memory` and the pinned revision. The version comes from `steps.metadata.outputs.version`. The scripts include `cpp/conan.lock` and host `compiler.cppstd=23`. Empty profile or option lists indicate no explicit value in that command. The only Audit workflow is `quality.yml`. The fake executable in `workflow-triggers.yml` provides no provider evidence. These fixtures exercise discovery. They do not build or publish Memory.

## Operator workflow

1. Run `setup --registry conan --onboard` to preview onboarding. Use `--execute --yes --no-browser` to check an existing session. A JFrog CLI profile must use verified HTTPS. Choose a masked reference with `--account REFERENCE` when offered. To resume, use the complete returned reference including any browser selection. Supply `JF_URL` for a specific instance. For a new cloud account use `--register` with [approved identity fields](../provider-workflows.md). Existing instances may require an invitation, SSO or administrator setup. If the session expires, complete `jf login` and repeat the check.
2. Prepare a JSON document outside the checkout. Set `PRM_JFROG_PLAN` to its absolute path and `JF_URL` to the matching HTTPS origin. Keep all credentials out of it. The example selects an existing upload step by ID. Replace the placeholder SHA with the reviewed branch tip. The branch must be trusted and the selected job must use the specified environment if one is supplied. Review every step that can request an ID token.
3. Use `setup --registry conan --jfrog --offline` for the desired binding. For a comparison, omit `--offline` and supply `PRM_JFROG_READ_TOKEN` from a secure store. The same read-only credentials enable a shared tenant snapshot for organization scans. Only the operator's URL receives these requests. Repositories cannot redirect this token to a discovered server.
4. Compare the GitHub job, referenced scripts, legacy consumers, JFrog provider, audience, claims, groups, repository order and deployment target. Use a dedicated group for each role and confirm its other grants with the administrator. A group mapping is global in JFrog. The project prefix identifies the group and the permission targets constrain repository access. An externally granted group privilege remains effective. Provider licensing and group membership must already exist.
5. For an authorized change use `setup --registry conan --jfrog --execute --yes` with a separate `PRM_JFROG_ADMIN_TOKEN` outside Actions. PRM reads back changes. Repeating the same aligned plan makes no writes. Resolve drift or a changed SHA before resuming. Existing secrets are never deleted by this operation. Check every legacy consumer before separately retiring credentials.

```json
{
  "url": "https://example.jfrog.io",
  "repository": "team/example",
  "project": "team",
  "registry": "conan",
  "ref": "refs/heads/main",
  "event": "push",
  "workflow": "release.yml",
  "job": "release",
  "step": "publish",
  "reviewedSha": "REPLACE_WITH_FULL_COMMIT_SHA",
  "action": "5a4fbe1e30dbb570cc62d2513421c4b9bc3c9959",
  "role": "deploy",
  "group": "team-deploy",
  "provider": "team-gh",
  "audience": "example",
  "mapping": "release",
  "package": "lib",
  "remote": "packages",
  "repositories": [
    {"key": "local", "rclass": "local"},
    {"key": "proxy", "rclass": "remote", "url": "https://approved.example/conan"},
    {"key": "packages", "rclass": "virtual", "repositories": ["local", "proxy"], "defaultDeploymentRepo": "local"}
  ],
  "release": {
    "lockfile": "conan.lock",
    "profiles": [
      {"name": "linux-x86", "build": "profiles/build", "host": "profiles/host", "os": "Linux", "arch": "x86_64", "settings": ["h:compiler.cppstd=23"], "options": ["h:lib/*:shared=False"]}
    ]
  }
}
```

A deploy step must actually add the remote using `CONAN_REMOTE_URL`, authenticate and upload to that remote. A shell wrapper can carry those commands. Only use a proxy approved for the packages concerned. Omit the proxy and its virtual membership for a local-only service. A clean client starts with public remotes disabled. The wizard supports a reviewed Bash step and the pinned [setup-jfrog-cli action](https://github.com/jfrog/setup-jfrog-cli/tree/5a4fbe1e30dbb570cc62d2513421c4b9bc3c9959). The client home is temporary. Keep the selected job isolated from untrusted code. For other registries the generic binding exposes `JF_URL` and the short-lived `JF_ACCESS_TOKEN` to the selected step. Repository provisioning in this adapter is specific to Conan.

Use a distinct mapping, group, provider and trusted workflow or environment per role. PRM requires visibility of the provider’s mappings and stops if another mapping could take precedence. The `read` role needs an install step with an explicit remote and `--build=never`, for example `conan install . -r packages --build=never`. The `audit` role needs a private `auditProvider` matching the argument to `conan audit list -p NAME`. Omit `repositories` for audit. Use `setup --registry conan --audit-provider NAME --execute --yes` in the trusted job. The exchange requires an Actions ID token, the exact repository, workflow, event, SHA, ref and job. PRM checks the private provider URL, makes a real CycloneDX request and requires a result for every locked build and runtime reference. A denied or unavailable Curation service cannot establish coverage. Publishing is independent of Curation. The [public ConanCenter registration flow](../provider-workflows.md#conan-audit) remains token based.

For independent scanners, provide a normalized `.package-registry-manager-scans.json` with results indexed by workflow filename, job ID and scanner executable. An example is `{"quality.yml":{"scan":{"trivy":{"status":"completed","results":[{"purl":"pkg:conan/lib@1","findings":0}]}}}}`. A report may describe coverage but remains unverified. Missing build and runtime references and unmapped indices are reported separately. An inventory alone or a skipped scanner supplies no scan results.

## Publication, recovery and verification

Run `setup --registry conan --publish-conan` to preview the release. The trusted Actions job can add `--execute --yes` to exchange its identity. Pass one profile entry for each intended OS, architecture and build/host pair. Supply `release.external` with `repository`, `sha`, `checkout`, `recipe`, `name` and `version` for a clean, already checked out external recipe. Paths are relative to the workspace, except `recipe` which is relative to `checkout`. Optional `release.buildInfo` selects a build by `name` and `number` in the plan’s project. PRM reports `build_info: linked` only if the returned build matches both fields and its modules include every exact Conan binary revision. The live test requires this evidence when requested. A missing build or unavailable service leaves the independent upload and install results intact. Upstream ConanCenter contributions follow the [separate contribution flow](../provider-workflows.md#conan-package-publication).

The permission check follows the virtual target. It needs positive evidence on the recipe and package paths or an exact scoped grant for the exchanged group. A 403 reading metadata leaves access unknown. Ask the repository owner to confirm the specific grant. No probe artifact is sent. Repeat an interrupted upload with the same profiles. Each profile uses a temporary output lockfile from `conan create` so the consumer has the exact new recipe revision and all original dependency pins. Existing exact revisions are reused, conflicting revisions stop publication, and a clean cache must install every binary with source builds disabled. `local-verified` means the local checks succeeded while automation remains unverified. Only a successful trusted run at the current revision with matching job, exchange step, upload step and uploaded revision evidence can verify automation.

```sh
cd js
node --test --test-concurrency=1 test/conan-evidence.test.mjs test/jfrog.test.mjs test/npm-artifact.test.mjs test/npm-exclusion.test.mjs test/npm-approval.test.mjs
PRM_CONAN_LOCAL=1 node --test test/jfrog-live.test.mjs
```

The second command needs Conan 2 and uses an invalid example domain without making a network request. It also builds a minimal Python-only recipe for two architecture settings, restores both archives to clean caches, checks integrity and compares binary revisions after locked installs with no source builds. The separate `PRM_JFROG_LIVE=1 node --test test/jfrog-live.test.mjs` requires an eligible disposable instance, a matching trusted Actions workflow, gh-manager access and the external plan. The deploy variant can upload real packages. Run after the trusted upload has completed at the same SHA so its evidence is available. For private Audit use a separate job with licensed access. An opt-in test skipped for lack of credentials supplies no live proof.

## npm diagnosis

- Run `status --ci-health --format json` against [Anygram at 65aa771](https://github.com/link-foundation/anygram/tree/65aa77150e50891bd528b0e3a142d446a18bb49c). The [failed preflight](https://github.com/link-foundation/anygram/actions/runs/52623295447/job/162844907017) has a nested HTTP 404 at token exchange. It cannot establish whether a publisher exists. Compare the canonical GitHub repository, maintainers and purpose against [the registry record](https://registry.npmjs.org/anygram/latest). Excluded packages retain their release linkage. Check ownership and availability of a scoped name before making any manual change.
- On the scoped checkout at `42d6c5b90980f1e1446df85128979879e5c2389d`, run `plan --registry npm --package @link-foundation/anygram --workflow release.yml`. Review the pushed SHA, lockfile, dependencies and hooks. A first publication requiring hooks needs `PRM_REVIEWED_NPM_BUILD` set to that full SHA. The executor runs `npm ci --ignore-scripts`, then the declared `prepack` and `prepare` individually with `npm run --ignore-scripts`, then `npm pack --ignore-scripts`. A changed fetched revision requires fresh review. Repeat at the same revision with the existing pin. A successful pack alone proves no publication.
- Run `PRM_FOCUS_SCREENSHOT=/tmp/npm-focus.png node --test test/npm-focus.test.mjs` from `js` with Playwright Chromium available. The [before](before.png) and [after](after.png) images show the browser fixture. Native prompt states are simulated in the delay and cancellation tests. A passive key button stays in the background. After a request, wait for visible and pending states. When native visibility is unavailable, check the existing window. After cancellation or expiry reopen the command with a fresh link.

## Design sources and alternatives

The [GitHub OIDC guidance](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-jfrog) and [JFrog Conan repository model](https://docs.jfrog.com/artifactory/docs/conan-repositories) inform the two-sided plan. The [JFrog platform Terraform provider](https://github.com/jfrog/terraform-provider-platform/tree/main/docs/resources) is an alternative for operators already managing trust as infrastructure. PRM uses the corresponding Access endpoints and [Artifactory permission targets](https://github.com/jfrog/jfrog-client-go/blob/master/artifactory/services/permissiontarget.go) to support the existing one-command preview and recovery flow. The [Conan Audit documentation](https://docs.conan.io/2/devops/audit.html) distinguishes private providers from public activation. The [npm lifecycle documentation](https://docs.npmjs.com/cli/using-npm/scripts/) describes pack hook order. Reusing gh-manager, browser-commander, Playwright and the native clients keeps provider-specific state out of repository files.
