import { resolveDockerImage } from "./containers.mjs";
import { guidance } from "./activation.mjs";
import { repositorySlug, identityCommand } from "./repository-identity.mjs";

export const reviewPath =
  /(?:^|\/)(?:vendor(?:ed)?|upstream(?:-translation-candidates)?|raw\/original|patch(?:es|ed)?|testapp|samples?|examples?|tests?|fixtures?)(?:\/|$)/i;
export function exclusion(item) {
  if (!item.publishable) {
    return "not publishable";
  }
  if (item.template_manifest) {
    return "resolve template identity";
  }
  if (item.identity_conflicts?.length) {
    return "resolve duplicate package identities";
  }
  if (item.repository_mismatches?.length) {
    return item.registry_identity ?? "confirm repository ownership";
  }
  if (
    !item.workflow &&
    !item.workflow_candidates?.length &&
    reviewPath.test(item.manifest)
  ) {
    return "review upstream copy or sample";
  }
  return null;
}

// An opt-in Docker image has no selectable name until its gate is resolved.
export async function selectionForProbe(inspection, options) {
  if (
    !options.offline &&
    options.package?.includes("/") &&
    !options.package.startsWith("@") &&
    (!options.registries?.length || options.registries.includes("docker-hub"))
  ) {
    const slug = repositorySlug(inspection.repository);
    for (const item of inspection.packages.filter((p) => p.docker_gate)) {
      await resolveDockerImage(item, { ...options, slug });
    }
  }
  return selectedInspection(inspection, options);
}

export function selectedInspection(inspection, options) {
  return {
    ...inspection,
    packages: inspection.packages.filter(
      (item) =>
        (!options.registries?.length ||
          options.registries.includes(item.registry)) &&
        (!options.package || item.name === options.package),
    ),
  };
}

// A denied request and an absent value can both look like a 404. Only a
// successful listing establishes absence before falling back to a wider scope.
export async function checkGate(item, repository, options) {
  const gate = item.authentication_gate,
    slug = repositorySlug(repository);
  if (!gate || gate.ineffective || !slug) {
    return;
  }
  const environmentScope = (env) =>
    env
      ? `repos/${slug}/environments/${encodeURIComponent(env)}/variables`
      : null;
  const consumers = item.authentication_consumers ?? [];
  const environments = new Set(
    [
      item.environment,
      ...consumers.filter((c) => c.step_gate).map((c) => c.environment),
    ].filter((env) => env && !env.includes("$" + "{{")),
  );
  const inherited = [
    `repos/${slug}/actions/variables`,
    `repos/${slug}/actions/organization-variables`,
  ];
  const scopes = [...Array.from(environments, environmentScope), ...inherited];
  delete gate.scope;
  const cache = (options.gateReads ??= new Map());
  gate.scopes = {};
  for (const path of scopes) {
    if (!cache.has(path)) {
      cache.set(
        path,
        identityCommand("gh", ["api", path, "--paginate", "--slurp"], options),
      );
    }
    const output = await cache.get(path);
    let state = "inaccessible";
    try {
      const pages = JSON.parse(output);
      if (
        !Array.isArray(pages) ||
        !pages.length ||
        pages.some((p) => !Array.isArray(p.variables))
      ) {
        throw new Error();
      }
      const entry = pages
        .flatMap((p) => p.variables)
        .find((v) => v.name.toUpperCase() === gate.variable.toUpperCase());
      if (!entry) {
        state = "absent";
      } else if (typeof entry.value === "string") {
        const active =
          gate.value === "nonempty"
            ? entry.value !== ""
            : entry.value.toLowerCase() === gate.value.toLowerCase();
        state = active ? "enabled" : gate.alternative ? "unknown" : "disabled";
      }
    } catch {
      /* A denied listing cannot prove absence. */
    }
    gate.scopes[path] = state;
  }
  const effective = (env) => {
    if (env && !environments.has(env)) {
      return { state: "unknown" };
    }
    const scope = [environmentScope(env), ...inherited].find(
      (key) => key && gate.scopes[key] !== "absent",
    );
    return scope ? { scope, state: gate.scopes[scope] } : { state: "absent" };
  };
  Object.assign(gate, effective(item.environment));
  for (const consumer of consumers) {
    if (consumer.step_gate) {
      consumer.gate_state = effective(consumer.environment).state;
    }
  }
  gate.selected_method =
    gate.state === "enabled"
      ? "oidc"
      : ["disabled", "absent"].includes(gate.state)
        ? "token-fallback"
        : "unknown";
  item.warnings = item.warnings?.filter(
    (w) => !w.startsWith("publishing selects OIDC only"),
  );
  if (gate.state !== "enabled") {
    (item.warnings ??= []).push(
      `Check ${gate.variable} for ${item.workflow} (${gate.state})`,
    );
  }
}

const checks = {
  "docker-hub":
    "check the Docker Hub organization OIDC connection, image push access and tag",
  ghcr: "check GitHub Packages Actions access, packages: write and image tag",
  swiftpm: "check the semantic version tag in the Swift package repository",
  "maven-central":
    "check the deployment in Central Portal and confirm public visibility",
  nuget:
    "inspect the signed-in NuGet Trusted Publishing policy, package scope and GitHub IDs",
  pypi: "check the project's PyPI Publishing settings with --verify-publishers",
  npm: "run --verify-publishers and approve npm trust list",
  "crates-io": "sign in to crates.io and run --verify-publishers",
};
export function readiness(item) {
  const workflow = item.workflow ?? null;
  const result = (state, action) => {
    if (
      item.authentication_gate &&
      !item.authentication_gate.ineffective &&
      state !== "excluded"
    ) {
      if (state === "verified") {
        state = item.authentication_consumers?.some(
          (c) => c.environment !== (item.environment ?? null),
        )
          ? "partial"
          : item.trusted_publishing === true &&
              item.expected_version_exists === true &&
              item.authentication_evidence?.some(
                (e) =>
                  e.upload === "after-exchange" &&
                  e.version === item.expected_version &&
                  e.version,
              )
            ? "verified"
            : "enabled";
      }
      if (state !== "mismatch") {
        action = guidance(item);
      }
    }
    return { workflow, state, action };
  };
  const reason = exclusion(item);
  if (
    reason &&
    item.repository_mismatches?.length &&
    item.repository_mismatches.every((m) => m.source === "trusted publisher") &&
    item.publisher_settings_verified === false
  ) {
    return result(
      "mismatch",
      "confirm the publisher repository before changing settings",
    );
  }
  if (reason) {
    return result("excluded", reason);
  }
  if (item.registry === "npm" && item.exists_on_registry === false) {
    return result(
      "missing",
      item.release_blocker ??
        "bootstrap the first npm publication, then configure the publisher",
    );
  }
  const check =
    checks[item.registry] ??
    `check ${item.registry} upload credentials and release settings`;
  if (!["npm", "crates-io", "pypi", "nuget"].includes(item.registry)) {
    return result("unsupported", check);
  }
  if (
    item.publisher_settings_reason ===
    "configured workflow does not match the checkout"
  ) {
    return result(
      "mismatch",
      "compare the configured filename with .github/workflows and update the publisher",
    );
  }
  if (!workflow) {
    return result(
      item.workflow_candidates?.length ? "unknown" : "missing",
      item.workflow_candidates?.length
        ? "select the publishing workflow with --workflow"
        : "identify or add the package publishing workflow",
    );
  }
  if (
    item.registry === "npm" &&
    item.publisher_validation === "expired" &&
    !item.publisher_receipt
  ) {
    return {
      workflow,
      state: "expired",
      action:
        "Confirm expiry in npm settings. Only with authorization, recreate the exact publisher and verify the original tag within two days.",
    };
  }
  if (item.publisher_settings_reason?.startsWith("npm grant unknown")) {
    return result("unknown", item.publisher_settings_reason);
  }
  if (item.configured_publishers?.length === 0) {
    return result(
      "missing",
      `register ${workflow} for ${item.name} on ${item.registry}${item.publishing_policy === "token-only" ? " and configure OIDC with id-token: write" : ""}`,
    );
  }
  if (
    item.publisher_settings_verified === false &&
    item.configured_publishers
  ) {
    return result(
      "mismatch",
      `check repository, workflow, environment and ${item.publish_operation ?? "direct"} permissions for ${workflow}`,
    );
  }
  if (
    item.publisher_settings_verified &&
    item.publisher_settings_reason === "recently confirmed npm publisher"
  ) {
    const exchange = item.authentication_evidence?.find(
      (e) => e.exchange !== "skipped",
    );
    if (exchange && Date.parse(exchange.at) < item.publisher_receipt?.created) {
      return result(
        "recently-confirmed",
        "The identity check predates the receipt. Verify on the next release.",
      );
    }
    if (exchange?.exchange === "failure") {
      return result(
        "conflict",
        "The npm identity check failed. Compare its workflow and environment with the receipt.",
      );
    }
    return result(
      "recently-confirmed",
      exchange?.exchange === "success"
        ? "Matching npm identity check succeeded. Verify provenance on the next release."
        : "Local receipt only. Live publisher settings have not been confirmed.",
    );
  }
  if (!item.publisher_settings_verified) {
    const why = item.publisher_settings_reason;
    return result(
      why?.startsWith("stale")
        ? "stale"
        : why === "live npm settings unavailable"
          ? "unavailable"
          : "inaccessible",
      why ?? check,
    );
  }
  if (!item.publishing_policy?.includes("oidc")) {
    return result("unknown", `verify OIDC and id-token: write in ${workflow}`);
  }
  if (item.nuget_preflight?.package_verify === "unknown") {
    return result(
      "unknown",
      "Verify the NuGet preflight separately from push permission",
    );
  }
  const gate = item.authentication_gate;
  if (gate && gate.state !== "enabled") {
    return result(
      ["absent", "disabled"].includes(gate.state) ? "missing" : "unknown",
      `check ${gate.variable} in GitHub Actions variables`,
    );
  }
  if (item.publish_operation === "stage") {
    return result(
      "staged",
      "check authenticated staging and required tests before manual review",
    );
  }
  if (item.registry === "npm" && item.publisher_validation !== "validated") {
    return result(
      "identity-only",
      "Settings match. Verify the npm exchange and validation status. New publishers need a trusted publish within two days.",
    );
  }
  return result("verified", "none");
}
export function summarizeReadiness(items) {
  const targets = items.filter((item) => item.readiness.state !== "excluded");
  return {
    total: targets.length,
    verified: targets.filter((item) => item.readiness.state === "verified")
      .length,
    ok:
      targets.length > 0 &&
      targets.every((item) => item.readiness.state === "verified"),
  };
}
