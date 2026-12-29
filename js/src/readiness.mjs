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
  const scopes = [
    ...(item.environment
      ? [`repos/${slug}/environments/${encodeURIComponent(item.environment)}`]
      : []),
    `repos/${slug}/actions`,
    // GitHub filters this list by the repository's access, including selected repositories.
    `repos/${slug}/actions/organization-variables`,
  ];
  gate.state = "unknown";
  for (const scope of scopes) {
    if (!/^\w+$/.test(gate.variable)) {
      break;
    }
    const output = await identityCommand(
      "gh",
      [
        "api",
        scope.endsWith("organization-variables") ? scope : `${scope}/variables`,
        "--paginate",
        "--jq",
        `.variables[] | select(.name == "${gate.variable}") | [.value,.visibility] | @json`,
      ],
      options,
    );
    if (typeof output !== "string") {
      break;
    }
    if (!output.trim()) {
      continue;
    }
    try {
      const [value] = JSON.parse(output);
      if (typeof value !== "string") {
        break;
      }
      gate.state =
        value.toLowerCase() === gate.value.toLowerCase()
          ? "enabled"
          : gate.alternative
            ? "unknown"
            : "disabled";
      gate.scope = scope;
    } catch {
      /* Unknown response shape. */
    }
    break;
  }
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
  const result = (state, action) => ({ workflow, state, action });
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
    !item.publisher_settings_verified ||
    item.publisher_settings_reason === "recently confirmed npm publisher"
  ) {
    return result(
      "inaccessible",
      item.publisher_settings_reason === "recently confirmed npm publisher"
        ? check
        : (item.publisher_settings_reason ?? check),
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
      gate.state === "disabled" ? "missing" : "unknown",
      `check ${gate.variable} in GitHub Actions variables`,
    );
  }
  if (item.publish_operation === "stage") {
    return result("staged", "approve the staged package for public release");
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
