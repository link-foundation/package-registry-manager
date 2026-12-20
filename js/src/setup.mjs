import {
  recordPack,
  reportPackWarnings,
  binEntries,
  readManifest,
} from "./pack-review.mjs";
export {
  packedEntry,
  packWarnings,
  developmentDirectories,
} from "./pack-review.mjs";
import { prepareGeneratedArtifact } from "./generated-artifact.mjs";
import { bootstrapNames, recoverBootstrap } from "./bootstrap-recovery.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout, stderr } from "node:process";

import { registerCleanup } from "./cleanup.mjs";
import { exec } from "./exec.mjs";
import { dispatchInputArgs } from "./workflow-inputs.mjs";

import {
  listsTrustedPublisher,
  openLink,
  runProcess,
  stripAnsi,
} from "./setup-process.mjs";
export { listsTrustedPublisher } from "./setup-process.mjs";
import { TRUST_STORED } from "./approvals.mjs";
import { connectAutomation } from "./automation.mjs";
import { validateCrate } from "./crate-validation.mjs";
import { runCratesApiStep } from "./crates-api.mjs";
import {
  CENTRAL_PACKAGIST_STEPS,
  runCentralPackagistStep,
} from "./central-packagist-steps.mjs";
import { detachedRunner, openInUserBrowser } from "./browser.mjs";
import { detectDefaultBrowser, openWithCommand } from "./default-browser.mjs";
import { CLEANUP_CONDITIONS } from "./flows.mjs";
import { setupCredential } from "./credential-setup.mjs";
import { rotateCratesToken } from "./crates-token-rotation.mjs";
import { checkNamePolicy, policyRefusal } from "./npm-policy.mjs";
import { namingError } from "./npm-similarity.mjs";
import { pagesSettingsUrl, pagesState } from "./pages.mjs";
import { packageDirectory } from "./plan.mjs";
import { twoFactorMode } from "./prerequisites.mjs";
import { getJson, probePackage } from "./registry-state.mjs";
import {
  identityProviderDomains,
  launchBrowser,
  signInDomains,
} from "./sign-in-import.mjs";
import { PUBLISH_REJECTED, selectReleaseRun } from "./release-runs.mjs";
import { runRepositoryRepair } from "./repository-repair.mjs";
import { buildPythonDistribution } from "./python.mjs";
import {
  publisherIdentities,
  publisherMatches,
} from "./repository-identity.mjs";
import { reportTokenSecrets, verifyTokenRevoked } from "./tokens.mjs";
import { cleanupMigratedSecrets } from "./migration-cleanup.mjs";

export { defaultBrowserProfile } from "./profile.mjs";

const PREFILLED_FORMS = new Set([
  "configure-trusted-publisher",
  "create-pending-publisher",
]);
const INTERACTIVE_CHECKS = new Set(["check-trust", "verify-trusted-publisher"]);
const PAGES_CHANGES = new Set(["enable-pages", "use-pages-workflow"]);
/** Checks whose failure is an answer, so their output is not echoed. */
const QUIET_CHECKS = new Set(["check-sign-in", "check-pages"]);
/** Where `--browser` opens URLs that need no automation. */
export const BROWSER_MODES = ["default", "automated"];

export { executePlan, executePlans } from "./setup-batch.mjs";

export class SetupSession {
  constructor(plan, options) {
    this.plan = plan;
    this.options = options;
    this.conditions = new Set(["verify-release", "release-dispatch"]);
    if (plan.package.exists_on_registry === false) {
      this.conditions.add("package-missing");
    }
    if (plan.package.trusted_publishing !== true || plan.mode === "repair") {
      this.conditions.add("trust-missing");
    }
    this.values = {};
    this.automation = options.automation ?? null;
    this.temporary = null;
    this.shim = null;
  }

  async run() {
    for (const step of this.plan.steps) {
      if (CLEANUP_CONDITIONS.has(step.when)) {
        // cleanup() runs these, even after a failed step.
      } else if (
        this.recoveryQueued &&
        [
          "trigger-release",
          "find-release-run",
          "watch-release",
          "wait-for-release",
        ].includes(step.id)
      ) {
        this.pendingReleaseSteps ??= [];
        this.pendingReleaseSteps.push(step);
      } else if (!step.when || this.conditions.has(step.when)) {
        this.log(`==> ${step.title}`);
        await this.runStep(step);
        if (this.outcome) {
          break;
        }
      } else if (this.options.verbose) {
        console.error(`skip ${step.id}: condition ${step.when} does not hold`);
      }
    }
    if (!this.outcome && this.incomplete?.length) {
      this.outcome = { status: "incomplete", incomplete: this.incomplete };
    }
  }

  /**
   * Registers the browser and temporary directories this session created so a
   * failed or interrupted run releases them. The normal cleanup path also
   * closes them; this covers Ctrl-C, a closed terminal, and unexpected throws.
   */
  ensureCleanupRegistered() {
    if (this.unregisterCleanup) {
      return;
    }
    this.unregisterCleanup = registerCleanup(async () => {
      await this.automation?.close().catch(() => {});
      this.automation = null;
      for (const directory of [
        this.temporary,
        this.shim?.directory,
        ...(this.importProfiles ?? []),
      ]) {
        if (directory) {
          await rm(directory, { recursive: true, force: true });
        }
      }
      this.shim = null;
      this.temporary = null;
    });
  }

  /**
   * Runs every cleanup step of the plan whose condition holds, including
   * those after a step that failed (#24).
   */
  async cleanup({ deferAuth = false, closeBrowser = true } = {}) {
    const deferred = [];
    for (const step of cleanupSteps(this.plan)) {
      if (
        deferAuth &&
        ["sign-out", "crates-sign-out"].includes(step.id) &&
        this.conditions.has(step.when)
      ) {
        if (step.id === "sign-out" && this.keepsSession(step)) {
          console.log(
            "Keeping the npm session for reuse; npm ends it after two hours, npm logout sooner.",
          );
        } else {
          deferred.push(step);
        }
      } else if (step.id === "sign-out" && this.keepsSession(step)) {
        console.log(
          "Keeping the npm session for reuse: the next run within two hours skips the sign-in while npm whoami succeeds. npm ends the session token after two hours; npm logout ends it now.",
        );
      } else if (this.conditions.has(step.when) && step.kind === "api") {
        this.log(`==> ${step.title}`);
        await (
          CENTRAL_PACKAGIST_STEPS.has(step.id)
            ? runCentralPackagistStep(this, step)
            : runCratesApiStep(this, step)
        ).catch((error) =>
          console.error(`warning: ${step.id} failed: ${error.message}`),
        );
      } else if (this.conditions.has(step.when)) {
        this.log(`==> ${step.title}`);
        try {
          const result = await this.runProcess(step, true);
          if (result.code !== 0) {
            console.error(`warning: ${step.id} exited with ${result.code}`);
          }
        } catch (error) {
          console.error(`warning: ${step.id} failed: ${error.message}`);
        }
      }
    }
    if (this.automation && closeBrowser) {
      await this.automation.close();
    }
    for (const directory of [
      this.temporary,
      this.shim?.directory,
      ...(closeBrowser ? (this.importProfiles ?? []) : []),
    ]) {
      if (directory) {
        await rm(directory, { recursive: true, force: true });
      }
    }
    this.shim = null;
    this.temporary = null;
    return deferred;
  }

  keepsSession(step) {
    return (
      (Boolean(this.options.keepSession) ||
        this.conditions.has("npm-name-refused")) &&
      this.conditions.has(step.when) &&
      step.command?.program === "npm"
    );
  }

  async runStep(step) {
    if (step.id === "publish-container") {
      const { runContainerPublish } = await import("./container-publish.mjs");
      return runContainerPublish(this, step);
    }
    if (CENTRAL_PACKAGIST_STEPS.has(step.id)) {
      return runCentralPackagistStep(this, step);
    }
    if (step.id === "audit-distribution-channel") {
      const { auditDistributionChannel } =
        await import("./distribution-channel.mjs");
      return auditDistributionChannel(this);
    }
    if (step.id === "verify-nuget-release") {
      if (this.options.nugetQueue) {
        this.options.nugetQueue.push(this);
        return;
      }
      const { verifyNugetRelease } = await import("./nuget-ci.mjs");
      return verifyNugetRelease(this);
    }
    if (step.id === "configure-nuget-policy") {
      const { configureNuget } = await import("./nuget-setup.mjs");
      return configureNuget(this);
    }
    if (step.id === "rotate-crates-token") {
      return rotateCratesToken(this);
    }
    if (step.id === "cleanup-migrated-secrets") {
      return cleanupMigratedSecrets(this);
    }
    if (
      [
        "check-repository-publisher",
        "verify-repository-publisher",
        "remove-old-publisher",
        "fix-manifest-repository",
      ].includes(step.id) ||
      (step.id === "rerun-release" && this.plan.mode === "repair")
    ) {
      return runRepositoryRepair(this, step);
    }
    switch (step.kind) {
      case "check":
        if (step.id === "prepare-generated-artifact") {
          return prepareGeneratedArtifact(this);
        }
        if (step.id === "build-package" && this.plan.registry === "pypi") {
          return buildPythonDistribution(
            step.command.program,
            this.cwd(step),
            this.options,
          );
        }
        if (step.id === "check-name-policy") {
          return checkNamePolicy(this.plan.package.name, {
            ...this.options,
            npmScope:
              this.options.npmScope ?? this.plan.repository?.github_owner,
          });
        }
        if (step.id === "check-registry") {
          return this.checkRegistry();
        }
        if (step.id === "verify-token-revoked") {
          return verifyTokenRevoked((message) => this.prompt(message), {
            ...this.options,
            env: this.options.env ?? process.env,
          });
        }
        return step.id === "verify-bins" ? this.verifyBins() : this.check(step);
      case "command":
        return step.id === "delete-token-secret"
          ? this.deleteTokenSecrets(step)
          : this.command(step);
      case "wait":
        return this.wait(step);
      case "browser":
        return this.browser(step);
      case "api":
        return step.id === "manage-registry-token"
          ? setupCredential(this)
          : runCratesApiStep(this, step);
      default:
        console.log(step.description);
        if (step.id === "confirm-oidc-cleanup") {
          if (this.conditions.has("oidc-release-verified")) {
            return;
          }
          const answer = await this.prompt(
            "Has a new release succeeded through OIDC without a stored registry token? [y/N] ",
          );
          if (!/^(?:y|yes)$/i.test(answer)) {
            throw new Error(
              "a verified OIDC release is required before deleting token secrets",
            );
          }
          return;
        }
        if (step.url) {
          console.log(`  ${step.url}`);
        }
        await this.prompt("Press Enter when this is done...");
    }
  }

  async checkRegistry() {
    const state = await probePackage(this.plan.package, this.options);
    if (state.exists === undefined) {
      throw new Error(
        `could not determine whether ${this.plan.package.name} exists on ${this.plan.registry}`,
      );
    }
    toggle(this.conditions, "package-missing", !state.exists);
    if (state.trusted === true && this.plan.mode !== "repair") {
      this.conditions.delete("trust-missing");
    }
    this.values.previous_version = state.version;
    if (
      !state.exists &&
      !this.plan.steps.some((s) => s.when === "package-missing")
    ) {
      throw new Error(
        `${this.plan.package.name} is missing from the registry; re-run plan to get the bootstrap steps`,
      );
    }
    console.log(
      state.exists
        ? "  The package exists; attaching trusted publishing."
        : "  The package is not published yet; bootstrapping it.",
    );
  }

  async check(step) {
    if (step.id === "inspect-release-run") {
      return this.inspectReleaseRun();
    }
    const result =
      step.id === "validate-package" && this.plan.registry === "crates-io"
        ? await validateCrate(this, step)
        : INTERACTIVE_CHECKS.has(step.id)
          ? await this.runProcess(step, false)
          : await this.capture(step);
    const output = String(result.stdout ?? "");
    switch (step.id) {
      case "check-sign-in":
        toggle(this.conditions, "signed-out", result.code !== 0);
        return;
      case "check-trust":
      case "verify-trusted-publisher": {
        const trusted =
          result.code === 0 &&
          (this.plan.mode === "repair"
            ? publisherIdentities(output).some((publisher) =>
                publisherMatches(publisher, this.plan.trusted_publisher),
              )
            : listsTrustedPublisher(output));
        toggle(this.conditions, "trust-missing", !trusted);
        if (step.id === "verify-trusted-publisher" && !trusted) {
          throw new Error(
            "npm does not list a trusted publisher for the package",
          );
        }
        return;
      }
      case "check-2fa":
      case "verify-2fa":
        return this.checkTwoFactor(step, result);
      case "read-release-failure":
        if (result.code !== 0) {
          console.error("warning: could not read the failed release log");
        } else if (bootstrapNames(output).length) {
          this.bootstrapNames = bootstrapNames(output);
          this.conditions.add("release-failed-publish");
          console.log(
            `  Bootstrap preflight requires ${this.bootstrapNames.join(", ")}; fresh existence and publisher checks are required before retry.`,
          );
        } else if (PUBLISH_REJECTED.test(output)) {
          console.log(
            "  It failed at publish: the registry rejected the workflow's trusted publishing identity (OIDC/E404/invalid-publisher). After attaching trust, its failed jobs can be re-run.",
          );
          this.conditions.add("release-failed-publish");
        } else {
          console.log(
            "  It failed for another reason, so trusted publishing alone will not fix it; it is not re-run.",
          );
        }
        return;
      case "audit-token-secrets":
        if (result.code !== 0) {
          console.error("warning: could not list repository secrets with gh");
          return;
        }
        this.tokenSecrets = reportTokenSecrets(output, this.plan.package);
        toggle(
          this.conditions,
          "token-secret-present",
          this.tokenSecrets.length > 0,
        );
        return;
      case "check-pages":
        return this.checkPages(result);
      case "find-release-run": {
        const [run] = result.code === 0 ? JSON.parse(output || "[]") : [];
        if (!run) {
          throw new Error("no release workflow run was found");
        }
        this.values.run_id = String(run.databaseId);
        return;
      }
      default:
        if (result.code !== 0) {
          throw new Error(
            `${step.command.program} exited with status ${result.code}`,
          );
        }
    }
  }

  checkTwoFactor(step, result) {
    let mode;
    try {
      mode = result.code === 0 ? twoFactorMode(result.stdout) : undefined;
    } catch {
      mode = undefined;
    }
    if (mode === undefined) {
      if (step.id === "verify-2fa") {
        throw new Error("could not read the npm profile to verify 2FA");
      }
      console.error(
        "warning: could not read the npm profile; npm trust requires two-factor authentication",
      );
      return;
    }
    if (mode) {
      console.log(`  Two-factor authentication is on (${mode}).`);
      this.conditions.delete("tfa-disabled");
      return;
    }
    if (step.id === "verify-2fa") {
      throw new Error(
        "two-factor authentication is still off; npm trust requires it, so nothing was published",
      );
    }
    console.log(
      "  Two-factor authentication is off; npm trust requires it, so turn it on before anything is published.",
    );
    this.conditions.add("tfa-disabled");
  }

  checkPages(result) {
    const state = pagesState(result);
    toggle(this.conditions, "pages-missing", state === "missing");
    toggle(this.conditions, "pages-legacy", state === "legacy");
    if (state === "workflow") {
      console.log(
        "  GitHub Pages is enabled with GitHub Actions as its source.",
      );
    } else if (state === "legacy") {
      console.log(
        "  GitHub Pages builds from a branch, so the workflow's deployment is not served.",
      );
    } else if (state === "missing") {
      console.log(
        "  GitHub Pages is not enabled, so the workflow's deployment fails with Not Found.",
      );
    } else {
      console.error(
        `warning: could not read the GitHub Pages site; check its source at ${this.pagesSettings()}`,
      );
    }
  }

  pagesSettings() {
    const { github_owner, github_repository } = this.plan.repository;
    return pagesSettingsUrl(`${github_owner}/${github_repository}`);
  }

  async inspectReleaseRun() {
    let selection;
    try {
      selection = await selectReleaseRun(this);
    } catch (error) {
      console.error(`warning: ${error.message}`);
      return;
    }
    const { run, publishFailure } = selection;
    if (!run) {
      console.log("  The release workflow has not run yet.");
      return;
    }
    const outcome = run.conclusion || run.status;
    console.log(
      `  The ${publishFailure ? "selected failed" : "latest"} release run ${outcome}: ${run.url}`,
    );
    if (publishFailure) {
      this.values.failed_run_id = String(run.databaseId);
      this.conditions.add("release-failed");
    }
  }

  async verifyBins() {
    const pack = this.plan.steps.find((item) => item.id === "pack");
    const source = await readManifest(
      path.join(this.cwd(pack), "package.json"),
    );
    const prefix = path.join(this.values.pack_destination, "install");
    const root = path.join(
      prefix,
      "node_modules",
      ...this.plan.package.name.split("/"),
    );
    // npm extracts the tarball's package/package.json unchanged.
    const packed = await readManifest(path.join(root, "package.json"));
    const removed = Object.keys(binEntries(source)).filter(
      (name) => !(name in binEntries(packed)),
    );
    if (removed.length > 0) {
      throw new Error(
        `the packed package.json has no bin ${removed.join(", ")}; npm removed it while packing, so correct the bin entries in package.json before the first publish`,
      );
    }
    const bins = Object.entries(binEntries(packed));
    if (bins.length === 0) {
      console.log("  The package has no bin entries.");
    }
    for (const [name, file] of bins) {
      // Windows links bins as .cmd shims, which cannot run without a shell.
      const command =
        process.platform === "win32"
          ? { program: "node", args: [path.join(root, file), "--version"] }
          : {
              program: path.join(prefix, "node_modules", ".bin", name),
              args: ["--version"],
            };
      if (this.options.verbose) {
        console.error(`+ (cd ${prefix} && ${render(command)})`);
      }
      const result = await exec(command.program, command.args, {
        cwd: prefix,
        capture: true,
        mirror: this.options.verbose,
        stdin: "ignore",
      });
      if (result.code !== 0) {
        if (!this.options.verbose) {
          stdout.write(String(result.stdout ?? ""));
          process.stderr.write(String(result.stderr ?? ""));
        }
        throw new Error(
          `bin ${name} (${file}) exited with status ${result.code} when run with --version from the installed tarball`,
        );
      }
      // A bin whose entry point never runs exits 0 without output.
      const output =
        String(result.stdout ?? "").trim() ||
        String(result.stderr ?? "").trim();
      if (!output) {
        throw new Error(
          `bin ${name} (${file}) printed nothing when run with --version from the installed tarball; make sure it runs when started through the node_modules/.bin symlink`,
        );
      }
      console.log(`  ${name} --version: ${output.split("\n")[0]}`);
    }
  }

  /** Deletes each leftover token secret, with one confirmation each. */
  async deleteTokenSecrets(step) {
    for (const name of this.tokenSecrets ?? []) {
      this.values.token_secret = name;
      await this.command(step);
    }
  }

  async command(step) {
    if (step.confirm && !this.options.yes) {
      const rendered = render(this.expand(step.command));
      const answer = await this.prompt(`Run \`${rendered}\`? [y/N] `);
      if (!/^(?:y|yes)$/i.test(answer)) {
        if (step.id === "first-publish") {
          throw new Error("the first publish was declined");
        }
        console.log(`  skipped ${step.id}`);
        return;
      }
    }
    if (step.id === "prepare-worktree") {
      this.temporary = await mkdtemp(path.join(os.tmpdir(), "prm-release-"));
      this.ensureCleanupRegistered();
      this.values.worktree = path.join(this.temporary, "worktree");
      this.values.pack_destination = this.temporary;
    }
    if (step.id === "rerun-release" && this.releaseSelection?.run) {
      if (this.bootstrapNames?.length) {
        if (this.options.recoveryQueue) {
          this.recoveryQueued = true;
          this.options.recoveryQueue.push({ session: this, step });
          return;
        }
        return recoverBootstrap(this);
      }
      console.log(
        `  Re-running failed release jobs: ${this.releaseSelection.run.url}`,
      );
    }
    // Pack output is captured so npm's warnings can be reviewed.
    const result =
      step.id === "pack"
        ? await this.capture(step)
        : await this.runProcess(step, true);
    if (result.code !== 0) {
      if (
        step.id === "first-publish" &&
        policyRefusal(String(result.stderr) + String(result.stdout))
      ) {
        this.conditions.add("npm-name-refused");
        const output = String(result.stderr) + String(result.stdout);
        const suggested = output.match(/@[a-z0-9._-]+\/[a-z0-9._-]+/g) ?? [];
        throw await namingError(
          this.plan.package.name,
          output.match(/similar to existing package\s+([^\s;]+)/i)?.[1] ??
            "another package",
          {
            ...this.options,
            npmScope:
              this.options.npmScope ?? this.plan.repository?.github_owner,
            nameAlternatives: suggested,
          },
        );
      }
      if (step.id === "attach-trusted-publisher") {
        console.error(
          "warning: npm trust failed; falling back to the browser form",
        );
        this.conditions.add("trust-cli-failed");
        return;
      }
      if (PAGES_CHANGES.has(step.id)) {
        console.error(
          `warning: could not change GitHub Pages (this needs repository administrator rights); set its source to GitHub Actions at ${this.pagesSettings()}`,
        );
        return;
      }
      if (step.id === "trigger-release") {
        if (await this.dispatchWithInputs(step, result)) {
          return;
        }
        console.error(
          "warning: could not dispatch the workflow; watching its latest run",
        );
        return;
      }
      throw new Error(
        `${step.command.program} exited with status ${result.code}`,
      );
    }
    if (step.id === "first-publish") {
      this.recordRecoveryChange();
    }
    if (step.id === "attach-trusted-publisher") {
      this.confirmTrustCreated(result.stdout);
    } else if (step.id === "sign-in") {
      this.conditions.add("tool-signed-in");
    } else if (step.id === "prepare-worktree") {
      this.conditions.add("worktree-created");
    } else if (step.id === "pack") {
      reportPackWarnings(result.stderr);
      this.recordPack(result.stdout);
    } else if (step.id === "rerun-release") {
      console.log("  Re-running the failed release jobs.");
      this.values.run_id = this.values.failed_run_id;
      this.conditions.delete("release-dispatch");
    }
  }

  /**
   * npm prints the stored configuration once `npm trust github` succeeds, so
   * that answer verifies it without a second 2FA-gated `npm trust list`.
   */
  recordRecoveryChange() {
    const publisher = this.plan.trusted_publisher;
    if (!publisher || !this.options.recoveryChanges) {
      return;
    }
    const key = `${publisher.organization}/${publisher.repository}:${publisher.workflow}`;
    const changes = this.options.recoveryChanges.get(key) ?? [];
    changes.push(this.plan.package.name);
    this.options.recoveryChanges.set(key, changes);
  }

  confirmTrustCreated(output) {
    if (TRUST_STORED.test(stripAnsi(output))) {
      this.recordRecoveryChange();
      console.log("  npm stored the trusted publisher.");
      this.conditions.delete("trust-missing");
    }
  }

  recordPack(output) {
    recordPack(this, output);
  }

  async wait(step) {
    const url = this.expandText(step.url);
    const deadline = Date.now() + (this.options.waitTimeoutMs ?? 20 * 60_000);
    const interval = this.options.pollIntervalMs ?? 5_000;
    for (;;) {
      const document = await getJson(url, this.options);
      if (
        document &&
        (step.id !== "confirm-provenance" ||
          isTrustedRelease(document, this.values))
      ) {
        if (step.id === "confirm-provenance") {
          this.conditions.add("oidc-release-verified");
        }
        console.log(`  ${url} is ready`);
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(`timed out waiting for ${url}`);
      }
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
  }

  async browser(step) {
    if (step.confirm && !this.options.yes) {
      console.log(`  ${step.description}`);
      const answer = await this.prompt(`${step.title}? [y/N] `);
      if (!/^(?:y|yes)$/i.test(answer)) {
        throw new Error(
          "the one-time first-publish token was declined; nothing was published",
        );
      }
    }
    // Only a form the tool fills needs the automated profile.
    const fill = PREFILLED_FORMS.has(step.id) && this.plan.trusted_publisher;
    await this.open(step.url, Boolean(fill));
    if (fill && this.automation) {
      await this.prefill(step.id === "create-pending-publisher");
      return;
    }
    await this.submitPrefilledSignIn({ formGraceMs: 3_000 });
    await this.prompt("Finish this step in the browser, then press Enter...");
    if (step.id === "create-pending-publisher") {
      this.conditions.delete("trust-missing");
    }
  }

  async prefill(pending = this.plan.mode !== "attach") {
    const { fillPublisherForm } = await import("./publisher-form.mjs");
    await fillPublisherForm(this, pending);
  }

  /**
   * Reuses a sign-in the person already completed in their own browser for a
   * registry that delegates to an identity provider, such as Docker Hub's
   * "Continue with GitHub". This runs before the form is submitted so the
   * provider sees the existing session instead of asking for a password or
   * passkey in the automated profile.
   */
  async importIdentityProviderCookies() {
    if (
      this.options.importIdentityProviderCookies === false ||
      this.importedIdentityProviderCookies ||
      identityProviderDomains(this.plan.registry).length === 0 ||
      typeof this.automation?.addCookies !== "function"
    ) {
      return undefined;
    }
    const { importSignInCookies } = await import("./sign-in-import.mjs");
    const source =
      this.options.signInCookieSource ??
      (process.platform === "darwin" ? { browser: "safari" } : undefined);
    if (!source) {
      return undefined;
    }
    try {
      const result = await importSignInCookies(
        this.automation,
        this.plan.registry,
        {
          source,
          ...this.options.importSignInOptions,
          warn: (message) => console.error(`warning: ${message}`),
        },
      );
      if (result.imported > 0) {
        this.importedIdentityProviderCookies = true;
        console.log(
          `  Imported ${result.imported} ${result.domains.join(" / ")} sign-in cookies from ${result.source.browser}.`,
        );
      }
      return result;
    } catch (error) {
      console.error(
        `warning: could not import identity-provider cookies: ${error.message}`,
      );
      return undefined;
    }
  }

  /** Submit a login form the browser prefilled, without reading its values. */
  async submitPrefilledSignIn(options = {}) {
    if (!this.automation) {
      return undefined;
    }
    await this.importIdentityProviderCookies();
    const { browserApplication, submitPrefilledSignIn } =
      await import("./publisher-form.mjs");
    return submitPrefilledSignIn(this.automation, {
      registry: this.plan.registry,
      route: this.options.signInRoute,
      savedLogin: await this.savedLogin(),
      app: browserApplication(this.options.browserOptions?.channel),
      pid: this.automation.pid?.(),
      log: (message) => console.log(message),
      ...options,
    });
  }

  /**
   * The password the maintainer saved in their own browser for this registry,
   * read once from the OS keychain so the automated page needs no Touch ID
   * autofill. Undefined when no such login exists.
   */
  async savedLogin() {
    if (this.savedLoginValue !== undefined) {
      return this.savedLoginValue;
    }
    const { savedLoginFor } = await import("./saved-login.mjs");
    const { signInDomains, sourceId } = await import("./sign-in-import.mjs");
    const browser =
      sourceId(this.options.openWith || this.browserName) ?? "chrome";
    this.savedLoginValue = await savedLoginFor(
      signInDomains(this.plan.registry, this.options.signInRoute),
      { browser },
    ).catch(() => undefined);
    return this.savedLoginValue;
  }

  /**
   * Closes the tab a failed sign-in attempt used, so expired links do not
   * leave one npm tab behind per retry.
   */
  async closeSignInPage() {
    const page = this.automation;
    if (!page) {
      return false;
    }
    try {
      if (typeof page.closePage === "function") {
        await page.closePage();
        return true;
      }
      if (typeof page.close === "function") {
        await page.close();
        this.automation = null;
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  /** Blocks until macOS is unlocked, then refocuses the automated browser. */
  async waitForScreenUnlock(options = {}) {
    const { waitForScreenUnlock } = await import("./session-lock.mjs");
    return waitForScreenUnlock({
      focus: () => this.activateBrowser(),
      log: (message) => console.log(message),
      ...options,
    });
  }

  /** Brings the automated browser to the front after the screen unlocks. */
  async activateBrowser() {
    if (!this.automation) {
      return false;
    }
    const [{ browserApplication }, { focusApplication }] = await Promise.all([
      import("./publisher-form.mjs"),
      import("./session-lock.mjs"),
    ]);
    return focusApplication({
      app: browserApplication(this.options.browserOptions?.channel),
      pid: this.automation.pid?.(),
    });
  }

  async open(url, automate = false) {
    if (this.options.noBrowser) {
      console.log(`Open ${url}`);
      return;
    }
    if (!automate && this.options.browser !== "automated") {
      const app = this.options.openWith;
      console.log(`Opening ${url} in ${app ?? this.defaultBrowserLabel()}`);
      try {
        if (app) {
          const { program, args } = openWithCommand(url, app);
          await detachedRunner()(program, args);
        } else {
          await openInUserBrowser(url);
        }
      } catch (error) {
        console.error(
          `warning: could not open ${app ?? "your default browser"} (${error.message}); open the URL yourself`,
        );
      }
      return;
    }
    const page = await this.visiblePage();
    try {
      await page.goto(url);
    } catch (error) {
      // A browser closed during navigation must not swallow the link.
      if (!this.automation?.closed?.()) {
        throw error;
      }
      await this.automation.close().catch(() => {});
      this.automation = null;
      await (await this.visiblePage()).goto(url);
    }
  }

  /**
   * The automated page, launched once. The crates.io sign-in step offers
   * `--browser-import default|auto` itself, once it knows a sign-in is missing.
   */
  async automatedPage(
    browser = this.options.browserOptions,
    quiet = false,
    headless = false,
  ) {
    quiet ||= this.options.quietBrowser;
    await this.waitForScreenUnlock();
    if (!this.automation) {
      const domains = this.options.domains ?? signInDomains(this.plan.registry);
      this.automation = await (
        this.options.connectAutomation ?? connectAutomation
      )({
        browser: await launchBrowser(browser, domains, {
          deferred: ["crates-io", "nuget"].includes(this.plan.registry),
          verbose: quiet ? false : this.options.verbose,
          ...this.options.importDiscovery,
        }),
        headless,
        profile: this.options.browserProfile,
        verbose: quiet ? false : this.options.verbose,
        domains,
      });
      this.ensureCleanupRegistered();
    }
    return this.automation;
  }

  /** Bring authentication and approval work into a visible browser. */
  async visiblePage() {
    if (this.automation?.closed?.()) {
      await this.automation.close().catch(() => {});
      this.automation = null;
    }
    if (this.automation?.headless) {
      await this.automation.close();
      this.automation = null;
    }
    return this.automatedPage();
  }

  /** Relaunches the automated browser with other options, such as an import. */
  async reconnect(browser) {
    await this.automation?.close();
    this.automation = null;
    return this.automatedPage(browser);
  }

  /**
   * Names the default browser once per run, so maintainers know where to look.
   * Runs before npm starts: links are opened from a synchronous output callback.
   */
  async detectDefaultBrowser() {
    const { noBrowser, browser, openWith, verbose } = this.options;
    if (noBrowser || openWith || browser === "automated") {
      return;
    }
    this.browserName ??= (await detectDefaultBrowser({ verbose })) ?? "";
  }

  defaultBrowserLabel() {
    return this.browserName
      ? `${this.browserName}, your default browser`
      : "your default browser";
  }

  cwd(step) {
    const relative = step.cwd ?? packageDirectory(this.plan.package.manifest);
    const expanded = this.expandText(relative);
    return path.isAbsolute(expanded)
      ? expanded
      : path.join(this.options.repository, expanded);
  }

  prepare(step) {
    const command = this.expand(step.command);
    const cwd = this.cwd(step);
    if (this.options.verbose) {
      console.error(`+ (cd ${cwd} && ${render(command)})`);
    }
    return { command, cwd };
  }

  async capture(step) {
    const { command, cwd } = this.prepare(step);
    const result = await exec(command.program, command.args, {
      cwd,
      env: process.env,
      capture: true,
      mirror: this.options.verbose,
      stdin: "ignore",
    });
    if (
      !this.options.verbose &&
      result.code !== 0 &&
      !QUIET_CHECKS.has(step.id)
    ) {
      stdout.write(String(result.stdout ?? ""));
      process.stderr.write(String(result.stderr ?? ""));
    }
    return result;
  }

  /**
   * `gh workflow run` fails with HTTP 422 when a workflow_dispatch input is
   * required. Read the workflow YAML and retry with declared defaults or the
   * first choice option, so a release does not need a manual command.
   */
  async dispatchWithInputs(step, result) {
    const output = String(result.stderr ?? "") + String(result.stdout ?? "");
    if (!/Required input .* not provided|HTTP 422/i.test(output)) {
      return false;
    }
    const workflow = step.command.args[2];
    if (!workflow) {
      return false;
    }
    const repoFlags = step.command.args.slice(3);
    const view = await exec(
      "gh",
      ["workflow", "view", workflow, "--yaml", ...repoFlags],
      {
        cwd: this.cwd(step),
        env: process.env,
        capture: true,
        mirror: this.options.verbose,
        stdin: "ignore",
      },
    );
    if (view.code !== 0) {
      return false;
    }
    let inputFlags;
    try {
      inputFlags = dispatchInputArgs(String(view.stdout ?? ""));
    } catch (error) {
      console.error(`warning: ${error.message}`);
      return false;
    }
    if (inputFlags.length === 0) {
      return false;
    }
    const retry = await exec("gh", [...step.command.args, ...inputFlags], {
      cwd: this.cwd(step),
      env: process.env,
      capture: true,
      mirror: this.options.verbose,
      stdin: "ignore",
    });
    if (retry.code !== 0) {
      return false;
    }
    const values = inputFlags.filter((_, index) => index % 2 === 1).join(", ");
    console.log(`  Dispatched the workflow with ${values}.`);
    return true;
  }

  runProcess(step, mirror, extra) {
    return runProcess(this, step, mirror, extra);
  }

  openLink(url, kind, signal) {
    return openLink(this, url, kind, signal);
  }

  expand(command) {
    return {
      program: command.program,
      args: command.args.map((arg) => this.expandText(arg)),
    };
  }

  expandText(text) {
    return text.replaceAll(
      /\{(\w+)\}/g,
      (match, key) => this.values[key] ?? match,
    );
  }

  log(message) {
    console.log(message);
  }

  /** Asks on the terminal, or through `options.prompt` when given. */
  prompt(message) {
    return (this.options.prompt ?? prompt)(message);
  }
}

/** The plan's cleanup steps, which run after every other step, even a failed one. */
export function cleanupSteps(plan) {
  return plan.steps.filter((step) => CLEANUP_CONDITIONS.has(step.when));
}

function isTrustedRelease(document, values) {
  return (
    Boolean(document._npmUser?.trustedPublisher) &&
    Boolean(document.dist?.attestations) &&
    document.version !== values.previous_version
  );
}

function toggle(set, value, enabled) {
  if (enabled) {
    set.add(value);
  } else {
    set.delete(value);
  }
}

function render(command) {
  return [command.program, ...command.args].join(" ");
}

/** Asks a question on the terminal; a closed stdin answers with "". */
export async function prompt(message) {
  const terminal = createInterface({ input: stdin, output: stderr });
  try {
    return await new Promise((resolve) => {
      terminal.once("close", () => resolve(""));
      terminal.question(message).then(resolve, () => resolve(""));
    });
  } finally {
    terminal.close();
  }
}
