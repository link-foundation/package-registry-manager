import { guidance } from "./activation.mjs";
import { validateIdentities } from "./identity-conflicts.mjs";
import { rm } from "node:fs/promises";
import { registerCleanup } from "./cleanup.mjs";
import { protectLegacyProfile } from "./profile.mjs";
import { SetupSession, prompt } from "./setup.mjs";
import { offerWorkflow } from "./workflow-proposal.mjs";
import { signInDomains } from "./sign-in-import.mjs";
import { oidcReleaseNote } from "./approvals.mjs";

function proposesWorkflow(plan) {
  return plan.steps.some(({ id }) =>
    ["add-publishing-workflow", "migrate-publishing-workflow"].includes(id),
  );
}

/** Validates a plan before running any registry or repository mutations. */
export function validatePlan(plan, execute = true) {
  if (
    execute &&
    process.env.PRM_NPM_STAGE &&
    (plan.registry !== "npm" ||
      plan.package.name !== process.env.PRM_NPM_STAGE ||
      !plan.steps.some((s) => s.id === "verify-stage") ||
      plan.steps.some((s) =>
        [
          "recover-release",
          "trigger-release",
          "rerun-release",
          "cleanup-migrated-secrets",
          "first-publish",
        ].includes(s.id),
      ))
  ) {
    throw new Error(
      "Staging only. Select the exact unpublished npm package with --registry npm --package and omit migration or recovery.",
    );
  }
  if (!plan.package.publishable) {
    throw new Error(
      `${plan.package.name} is not publishable: ${(plan.package.problems ?? []).join("; ")}`,
    );
  }
  if (execute && plan.skipped_reason && !proposesWorkflow(plan)) {
    throw new Error(plan.skipped_reason);
  }
  if (
    execute &&
    plan.package.exists_on_registry === false &&
    plan.package.npm_build_hooks?.length &&
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(
      process.env.PRM_REVIEWED_NPM_BUILD ?? "",
    )
  ) {
    const pack = plan.steps.find((s) => s.id === "pack");
    if (pack) {
      throw new Error(pack.description);
    }
  }
  const python = plan.prerequisites?.find(
    (item) => item.id === "python" && item.ok === false,
  );
  if (execute && python) {
    throw new Error(`${python.detected}; ${python.required}`);
  }
}

/** Runs one package, using the same executor as setup --all. */
export async function executePlan(plan, options) {
  return executePlans([plan], options, false);
}

/** Runs all plans with one browser session and defers sign-out until the end. */
export async function executePlans(plans, options, summary = true) {
  validateIdentities(plans);
  options = {
    ...options,
    reads: new Map(),
    npmAuth: options.npmAuth ?? {},
    rotatedSecrets: options.rotatedSecrets ?? new Map(),
    recoveryChanges: new Map(),
    centralPairs: new Map(),
    centralNamespaces: new Map(),
    centralPlans: plans.filter(
      (p) => p.registry === "maven-central" && !p.skipped_reason,
    ),
    recoveryQueue: [],
    nugetQueue: [],
  };
  if (plans.length === 0) {
    throw new Error("no publishable package manifests were found");
  }
  const ready = [];
  let blocked;
  for (const plan of plans) {
    try {
      validatePlan(plan, options.execute);
      ready.push(plan);
    } catch (error) {
      if (!options.accountScan) {
        throw error;
      }
      blocked ??= error;
      console.error(
        `${plan.repository.github_owner}/${plan.repository.github_repository}: ${plan.registry}: ${plan.package.name}: blocked: ${error.message}`,
      );
    }
  }
  if (blocked) {
    if (ready.length) {
      await executePlans(ready, options, summary);
    }
    throw blocked;
  }
  const quiet = !options.execute && options.format === "json";
  for (const plan of plans) {
    if (!quiet && plan.mode === "complete") {
      const status = plan.package.trusted_publishing
        ? "already publishes through trusted publishing"
        : "already has the requested trusted publisher";
      console.log(
        `${plan.package.name} ${status}; ${plan.steps.length ? "only the repository checks remain." : "nothing to do."}`,
      );
    }
  }
  if (
    plans.every((plan) => plan.mode === "complete" && plan.steps.length === 0)
  ) {
    const outcomes = plans.map((plan) => ({
      registry: plan.registry,
      package: plan.package.name,
      status: "complete",
    }));
    printSummary(outcomes, summary && !quiet);
    return outcomes;
  }
  if (!options.execute) {
    if (!quiet) {
      console.log(
        "Dry run only. Re-run with --execute to run these steps and open the registry.",
      );
    }
    return [];
  }
  const missing = plans.filter(proposesWorkflow);
  if (missing.length) {
    if (options.accountScan) {
      const outcomes = [];
      for (const root of new Set(missing.map((plan) => plan.repository.root))) {
        const group = missing.filter((plan) => plan.repository.root === root);
        const result = await (options.offerWorkflow ?? offerWorkflow)(group, {
          ...options,
          repository: root,
          inspection: undefined,
          prompt: options.prompt ?? prompt,
        });
        outcomes.push(
          ...group.map((plan) => ({
            registry: plan.registry,
            package: plan.package.name,
            repository: `${plan.repository.github_owner}/${plan.repository.github_repository}`,
            ...result,
          })),
        );
      }
      const ready = plans.filter((plan) => !missing.includes(plan));
      if (ready.length) {
        outcomes.push(...(await executePlans(ready, options, false)));
      }
      printSummary(outcomes, summary);
      return outcomes;
    }
    const result = await offerWorkflow(missing, {
      ...options,
      prompt: options.prompt ?? prompt,
    });
    const outcomes = plans.map((plan) => ({
      registry: plan.registry,
      package: plan.package.name,
      status: missing.includes(plan) ? result.status : "blocked",
      ...(result.url ? { url: result.url } : {}),
    }));
    printSummary(outcomes, summary);
    return outcomes;
  }
  if (options.browserProfile) {
    await protectLegacyProfile(
      options.repository,
      options.browserProfile,
      options,
    );
  }
  const domains = [
    ...new Set(plans.flatMap((plan) => signInDomains(plan.registry))),
  ];
  let automation = options.automation ?? null;
  const deferred = new Map();
  const importedProfiles = new Set();
  // Ctrl-C, a kill, or an unexpected throw must still close the browser this
  // run launched and remove the temporary profiles it imported.
  const unregister = registerCleanup(async () => {
    try {
      await automation?.close?.();
    } catch {
      // A browser that is already gone needs no further cleanup.
    }
    for (const profile of importedProfiles) {
      await rm(profile, { recursive: true, force: true }).catch(() => {});
    }
  });
  const outcomes = [];
  const sessions = [];
  let failure;
  let preserveNpmSession = false;
  try {
    for (const plan of plans) {
      const session = new SetupSession(plan, {
        ...options,
        repository: options.accountScan
          ? plan.repository.root
          : options.repository,
        automation,
        domains,
      });
      sessions.push(session);
      try {
        await session.run();
        outcomes.push({
          registry: plan.registry,
          package: plan.package.name,
          repository: `${plan.repository.github_owner}/${plan.repository.github_repository}`,
          status: session.pendingStage
            ? "pending-review"
            : plan.steps.length === 0
              ? "complete"
              : "configured",
          ...session.outcome,
        });
        if (plan.trusted_publisher?.workflow) {
          if (
            plan.registry === "npm" &&
            !session.conditions.has("oidc-release-verified")
          ) {
            console.log(
              `npm publisher settings ${plan.package.publisher_settings_verified ? "verified" : "unverified"}. A release through ${plan.trusted_publisher.workflow} remains unverified.`,
            );
          } else if (plan.package.authentication_gate) {
            console.log(
              guidance(
                plan.package,
                plan.trusted_publisher.environment,
                plan.trusted_publisher.workflow,
              ),
            );
          } else {
            console.log(
              `\n${oidcReleaseNote(plan.trusted_publisher.workflow)}`,
            );
          }
        }
      } catch (error) {
        outcomes.push({
          registry: plan.registry,
          package: plan.package.name,
          status: "failed",
        });
        failure = error.selection ? error : (failure ?? error);
      } finally {
        preserveNpmSession ||= session.conditions.has("npm-name-refused");
        const steps = await session.cleanup({
          deferAuth:
            plans.length > 1 ||
            session.recoveryQueued ||
            options.nugetQueue.includes(session),
          closeBrowser: false,
        });
        for (const profile of session.importProfiles ?? []) {
          importedProfiles.add(profile);
        }
        automation = session.automation;
        for (const step of steps) {
          deferred.set(`${plan.registry}:${step.id}`, { session, step });
        }
      }
      if (failure && (failure.selection || !options.accountScan)) {
        break;
      }
    }
    if (!failure) {
      for (const session of options.nugetQueue) {
        session.options = { ...session.options, nugetQueue: undefined };
        await session.runStep({ id: "verify-nuget-release" });
      }
      const recovered = new Set();
      for (const { session, step } of options.recoveryQueue) {
        const key = `${session.plan.repository.root}:${session.releaseSelection.run.databaseId}`;
        session.options = { ...session.options, recoveryQueue: undefined };
        session.automation = automation;
        if (!recovered.has(key)) {
          await session.runStep(step);
          recovered.add(key);
        }
        for (const pending of session.pendingReleaseSteps ?? []) {
          if (!pending.when || session.conditions.has(pending.when)) {
            await session.runStep(pending);
          }
        }
      }
      for (const [index, session] of sessions.entries()) {
        if (session.outcome) {
          Object.assign(outcomes[index], session.outcome);
        }
      }
    }
  } finally {
    for (const { session, step } of deferred.values()) {
      if (preserveNpmSession && step.id === "sign-out") {
        console.log(
          "Keeping the npm session after a naming refusal; rename the package and retry.",
        );
        continue;
      }
      session.automation = automation;
      try {
        await session.runStep(step);
      } catch (error) {
        console.error(`warning: ${step.id} failed: ${error.message}`);
      } finally {
        if (session.shim?.directory) {
          await rm(session.shim.directory, { recursive: true, force: true });
        }
      }
    }
    try {
      await automation?.close?.();
    } catch (error) {
      console.error(`warning: closing the browser failed: ${error.message}`);
    }
    for (const profile of importedProfiles) {
      await rm(profile, { recursive: true, force: true }).catch(() => {});
    }
    for (const plan of plans.slice(outcomes.length)) {
      outcomes.push({
        registry: plan.registry,
        package: plan.package.name,
        status: "not-run",
      });
    }
    printSummary(outcomes, summary);
    unregister();
  }
  if (failure) {
    throw failure;
  }
  return outcomes;
}

function printSummary(outcomes, enabled) {
  if (enabled) {
    console.log("\nSetup summary:");
    for (const item of outcomes) {
      console.log(
        `- ${item.repository ? `${item.repository}: ` : ""}${item.registry}: ${item.package}: ${item.status}${item.secret_scope ? `; ${item.secret_scope} secret` : ""}${item.fallback_reason ? `; ${item.fallback_reason}` : ""}${item.url ? ` (${item.url})` : ""}`,
      );
    }
  }
}
