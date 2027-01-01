import { pagesSettingsUrl, pagesState } from "./pages.mjs";
import { twoFactorMode } from "./prerequisites.mjs";
import { probePackage } from "./registry-state.mjs";
import { selectReleaseRun } from "./release-runs.mjs";
import { SetupBrowserSession } from "./setup-browser.mjs";

export class SetupChecks extends SetupBrowserSession {
  async checkRegistry() {
    const state = await probePackage(this.plan.package, this.options);
    if (this.plan.steps.some((s) => s.id === "verify-stage")) {
      if (state.exists === true) {
        throw new Error(
          "The package is already public. No staging bootstrap allowed.",
        );
      }
      this.stagePlaceholder = state.version_state === "stage-placeholder";
      if (this.stagePlaceholder) {
        this.conditions.add("package-missing");
        return;
      }
    }
    if (state.version_state === "processing") {
      throw new Error(state.registry_state_reason);
    }
    if (state.exists === undefined) {
      throw new Error(
        `could not determine whether ${this.plan.package.name} exists on ${this.plan.registry}`,
      );
    }
    this.owners = state.registry_owners;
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
      this.stageTwoFactor = true;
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
    if (!publishFailure && run.conclusion === "failure") {
      console.log(
        "  Retry skipped. No eligible failed publishing job remains or publication already succeeded.",
      );
    }
    if (publishFailure) {
      this.values.failed_run_id = String(run.databaseId);
      this.conditions.add("release-failed");
    }
  }
}

export function toggle(set, value, enabled) {
  if (enabled) {
    set.add(value);
  } else {
    set.delete(value);
  }
}
