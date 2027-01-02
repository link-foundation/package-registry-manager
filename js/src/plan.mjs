import { guidance } from "./activation.mjs";
import { containerStep } from "./container-publish.mjs";
import { cppPlan } from "./cpp-distribution.mjs";
import { swiftPlan } from "./swift-distribution.mjs";
import {
  BOOTSTRAP_CONDITIONS,
  cratesFlow,
  dockerHubFlow,
  ghcrFlow,
  npmFlow,
  pypiFlow,
} from "./flows.mjs";
import { credentialPolicy } from "./credential-cycle.mjs";
import { packagistSteps, trustedFlow, tokenFlow } from "./extra-flows.mjs";
import { bootstrapRef } from "./bootstrap-reference.mjs";
import { pagesSteps } from "./pages.mjs";
import { planPrerequisites } from "./prerequisites.mjs";
import { TRUSTED_REGISTRIES } from "./publishers.mjs";
import { applyPython } from "./python.mjs";
import {
  applyPublisherTarget,
  verifyPublisherSettings,
} from "./repository-identity.mjs";
import { repairSteps } from "./repository-repair.mjs";

const FLOWS = new Map([
  ["npm", npmFlow],
  ["crates-io", cratesFlow],
  ["pypi", pypiFlow],
  ["docker-hub", dockerHubFlow],
  ["ghcr", ghcrFlow],
  ["rubygems", trustedFlow],
  ["nuget", trustedFlow],
  ["jsr", trustedFlow],
]);

/**
 * Builds one setup plan per package. `options.verifyRelease` appends the
 * release-verification steps to flows that support them. With
 * `options.environment` (from `probeEnvironment`) npm trust runs through the
 * npm that the local Node.js supports, and each plan lists its prerequisites;
 * `options.browser` describes where browser pages open. `options.workflow`
 * and `options.publisherEnvironment` override the detected trusted-publisher
 * workflow file and GitHub environment.
 */
export function buildPlans(inspection, selected = [], options = {}) {
  const registries = new Set(selected);
  return inspection.packages
    .filter((item) => registries.size === 0 || registries.has(item.registry))
    .map((item) =>
      buildPlan(inspection, item, {
        ...options,
        scoped: options.scoped || registries.size > 0,
      }),
    );
}

function buildPlan(inspection, packageInfo, options) {
  const owners = packageInfo.registry_owners;
  const owner =
    packageInfo.registry_account ?? inspection.repository.github_owner;
  let reason;
  if (
    packageInfo.repository_mismatches?.some(
      ({ source }) => source === "manifest",
    )
  ) {
    reason = "manifest repository mismatch";
  } else if (packageInfo.registry_identity) {
    reason = packageInfo.registry_identity;
  } else if (
    packageInfo.template_manifest ||
    /^(my-package|my_package|.*-ai-driven-development-pipeline-template)$/i.test(
      packageInfo.name.split("/").at(-1),
    )
  ) {
    reason = "template placeholder";
  } else if (
    packageInfo.registry !== "npm" &&
    owners?.length &&
    owner &&
    !owners.some((name) => name?.toLowerCase() === owner.toLowerCase())
  ) {
    reason = "package maintained by another account";
  }
  if (reason) {
    return {
      ...basePlan(inspection, packageInfo, []),
      skipped_reason: `Blocked: ${reason}. Rename the package and update repository in the manifest, then re-run setup.`,
    };
  }

  if (
    packageInfo.publishable &&
    ["docker-hub", "ghcr"].includes(packageInfo.registry) &&
    !options.manual
  ) {
    const plan = basePlan(inspection, packageInfo, [
      containerStep(packageInfo, options.container),
    ]);
    if (options.ref && plan.steps[0].container_path === "local") {
      throw new Error("Check out --ref before publishing a container locally");
    }
    plan.package = {
      ...packageInfo,
      workflow: options.workflow ?? packageInfo.workflow,
    };
    if (packageInfo.registry === "docker-hub") {
      plan.credential_policy.description =
        "docker-hub: stored Docker credential or DOCKERHUB_TOKEN; no OIDC push authentication";
    }
    if (packageInfo.exists_on_registry === false) {
      plan.mode = "bootstrap";
    }
    return plan;
  }
  if (options.recoverRelease) {
    // The exact target will be checked separately. An old release's trust
    // cannot establish that the current publisher is still configured.
    const item = structuredClone(packageInfo);
    if (item.registry === "npm" && !item.publisher_settings_verified) {
      delete item.trusted_publishing;
    }
    return buildSetupPlan(inspection, item, options);
  }
  const versionMode = versionPlanMode(packageInfo);
  if (
    !packageInfo.publishable ||
    !versionMode ||
    (options.rotateToken && packageInfo.registry === "crates-io")
  ) {
    return buildSetupPlan(inspection, packageInfo, options);
  }

  const plan = buildSetupPlan(inspection, packageInfo, options);
  if (plan.package.publisher_validation === "expired" && plan.skipped_reason) {
    return plan;
  }
  const { version, latest_version: latest = "a newer version" } = packageInfo;
  if (versionMode !== "release") {
    const step =
      versionMode === "stale-version"
        ? {
            id: "review-manifest-version",
            title: `Review stale manifest version ${version}`,
            description: `The registry already reports ${latest}. Reconcile the source version with the published releases before planning another release.`,
          }
        : {
            id: "recheck-manifest-version",
            title: "Recheck the exact manifest version",
            description:
              "Retry the registry lookup and verify the exact version before deciding whether to release it.",
          };
    if (plan.mode !== "repair") {
      plan.mode = versionMode;
    }
    if (plan.mode !== "repair" && !options.migrate && !options.addPublishJob) {
      plan.steps = plan.steps.filter(({ id }) =>
        ["check-pages", "enable-pages", "use-pages-workflow"].includes(id),
      );
      delete plan.prerequisites;
      const prerequisites = planPrerequisites(
        plan,
        options.environment,
        options.browser,
      );
      if (prerequisites.length > 0) {
        plan.prerequisites = prerequisites;
      }
    }
    plan.steps.push({ ...step, kind: "manual" });
    return plan;
  }

  if (plan.mode !== "repair") {
    plan.mode = "release";
  }
  const workflow = options.workflow ?? packageInfo.workflow;
  const instruction =
    packageInfo.registry === "go-modules"
      ? `Publish the Go module using its repository tag for ${version}, then request that exact version from the Go proxy.`
      : packageInfo.registry === "packagist"
        ? `Publish the repository tag for ${version}, then verify that Packagist indexes the exact version from the release.`
        : workflow
          ? `Release through the existing ${workflow} workflow and verify the exact version in the registry.`
          : "Use a reviewed publishing workflow to release the manifest version and verify it in the registry.";
  const step = {
    id: "publish-version",
    title: `Publish version ${version}`,
    kind: "manual",
    description: instruction,
  };
  const index = plan.steps.findIndex((candidate) =>
    [
      "publish-tag",
      "verify-oidc-release",
      "verify-central-publication",
      "verify-nuget-release",
      "verify-packagist-package",
    ].includes(candidate.id),
  );
  if (index === -1) {
    plan.steps.push(step);
  } else {
    plan.steps.splice(
      index,
      plan.steps[index].id === "publish-tag" ? 1 : 0,
      step,
    );
  }
  return plan;
}

function buildSetupPlan(inspection, packageInfo, options) {
  if (
    options.rotateToken &&
    packageInfo.registry === "crates-io" &&
    packageInfo.publishable
  ) {
    const plan = basePlan(inspection, packageInfo, [
      {
        id: "rotate-crates-token",
        title: `Rotate ${options.rotateToken} through crates.io`,
        kind: "api",
        confirm: true,
        description:
          "Match the existing token by ID or name and secret update time, copy its endpoint and crate scopes, store the replacement and expiry through gh-manager, verify every consumer in CI, then revoke the old token. Migrate the listed repositories to trusted publishing.",
      },
    ]);
    plan.credential_policy = {
      mode: "token",
      description:
        "Explicit maintenance of a legacy crates.io secret during migration to trusted publishing",
    };
    return plan;
  }
  if (!packageInfo.publishable) {
    return {
      ...basePlan(inspection, packageInfo, []),
      skipped_reason: skippedReason(packageInfo),
    };
  }
  const command = (program, args) => ({ program, args });
  if (
    (options.migrate || options.addPublishJob) &&
    packageInfo.publishing_policy?.startsWith("variable-gated-oidc-")
  ) {
    const gate = packageInfo.authentication_gate;
    const consumers = packageInfo.authentication_consumers ?? [];
    if (
      options.migrate &&
      !options.manual &&
      packageInfo.registry === "crates-io" &&
      packageInfo.exists_on_registry === true &&
      gate?.value === "true" &&
      !gate.ineffective &&
      packageInfo.workflow &&
      !options.workflow &&
      !options.publisherEnvironment &&
      consumers.some((c) => c.role === "upload") &&
      (packageInfo.workflow_jobs ?? []).every((id) =>
        consumers.some((c) => c.job === id),
      ) &&
      consumers.every(
        (c) =>
          c.step_gate &&
          c.id_token === true &&
          c.workflow === packageInfo.workflow &&
          c.environment === (packageInfo.environment ?? null) &&
          !String(c.environment).includes("${{"),
      )
    ) {
      const plan = flowPlan(inspection, packageInfo, {
        ...options,
        migrate: false,
      });
      if (plan.trusted_publisher) {
        plan.mode = "attach";
        plan.steps = [
          {
            id: "crates-sign-in",
            kind: "api",
            title: "Verify crates.io sign-in",
            description: "Reuse the signed-in crates.io profile.",
          },
          {
            id: "reconcile-oidc-variable",
            kind: "api",
            confirm: true,
            title: `Verify publisher and enable ${gate.variable}`,
            description:
              "Read back the matching publisher before activating OIDC. Keep fallback secrets.",
          },
          {
            id: "crates-sign-out",
            kind: "api",
            when: "crates-signed-in",
            title: "Finish crates.io session",
            description: "Respect the selected sign-out policy.",
          },
        ];
        return plan;
      }
    }
    return basePlan(inspection, packageInfo, [
      {
        id: "enable-oidc-variable",
        title: `Check authentication claims before enabling ${
          packageInfo.authentication_gate?.variable
        }`,
        kind: "manual",
        confirm: true,
        description: guidance(
          packageInfo,
          options.publisherEnvironment,
          options.workflow,
        ),
      },
    ]);
  }
  if (
    (options.migrate || options.addPublishJob) &&
    ["crates-io", "npm", "pypi", "nuget"].includes(packageInfo.registry) &&
    (packageInfo.publishing_policy
      ? packageInfo.publishing_policy !== "oidc-with-token-fallback" &&
        (options.migrate ||
          ["token-only", "mixed-authentication"].includes(
            packageInfo.publishing_policy,
          ))
      : packageInfo.token_secrets?.length)
  ) {
    return basePlan(inspection, packageInfo, [
      {
        id: "migrate-publishing-workflow",
        title: "Convert token publishing in a reviewed pull request",
        kind: "manual",
        confirm: true,
        description:
          "Convert existing publishing jobs and reusable callers to OIDC, preserve the release commands and environment, and retain token secrets as fallback. Review and merge the PR, then re-run setup --migrate to register trust and verify an OIDC release while retaining fallback secrets by default.",
      },
    ]);
  }
  const check = (id, title, description, commandSpec) => ({
    id,
    title,
    kind: "check",
    description,
    command: commandSpec,
  });
  let steps;

  switch (packageInfo.registry) {
    case "cmake":
    case "conan":
    case "vcpkg":
      return basePlan(inspection, packageInfo, cppPlan(packageInfo));
    case "npm":
    case "crates-io":
    case "pypi":
    case "docker-hub":
    case "ghcr":
    case "rubygems":
    case "nuget":
    case "jsr":
      return flowPlan(inspection, packageInfo, options);
    case "swiftpm": {
      const { github_owner, github_repository } = inspection.repository ?? {};
      return basePlan(
        inspection,
        packageInfo,
        swiftPlan(
          packageInfo,
          github_owner && github_repository
            ? `${github_owner}/${github_repository}`
            : null,
        ),
      );
    }
    case "go-modules":
      steps = [
        check(
          "test-module",
          "Test the Go module",
          "Run all module tests before tagging a semantic version.",
          command("go", ["test", "./..."]),
        ),
        {
          id: "publish-tag",
          title: "Push a semantic-version tag",
          kind: "manual",
          description:
            "Go modules are published from repository tags; after pushing the tag, request it through proxy.golang.org.",
          url: "https://go.dev/ref/mod#publishing-a-module",
        },
      ];
      break;
    case "maven-central":
    case "vscode-marketplace":
    case "open-vsx":
    case "chrome-web-store":
      if (!packageInfo.workflow && !options.workflow) {
        return {
          ...basePlan(inspection, packageInfo, []),
          skipped_reason: `no workflow publishes ${packageInfo.name} to ${packageInfo.registry}; pass --workflow <file> for an explicit setup target`,
        };
      }
      steps = tokenFlow(packageInfo);
      break;
    case "packagist":
      steps = packagistSteps(packageInfo);
      break;
    default:
      throw new Error(`no setup plan for registry ${packageInfo.registry}`);
  }

  const plan = basePlan(inspection, packageInfo, steps);
  if (
    packageInfo.registry === "maven-central" &&
    packageInfo.exists_on_registry === false &&
    packageInfo.manifest_version_exists === false
  ) {
    plan.mode = "bootstrap";
  }
  return plan;
}

function basePlan(inspection, packageInfo, steps) {
  return {
    schema_version: 1,
    registry: packageInfo.registry,
    credential_policy: credentialPolicy(packageInfo.registry),
    package: structuredClone(packageInfo),
    repository: structuredClone(inspection.repository),
    steps,
  };
}

function flowPlan(inspection, packageInfo, options) {
  const { github_owner, github_repository } = inspection.repository;
  const slug =
    github_owner && github_repository
      ? `${github_owner}/${github_repository}`
      : null;
  const trusted = TRUSTED_REGISTRIES.includes(packageInfo.registry);
  const workflow =
    (trusted ? options.workflow : null) ?? packageInfo.workflow ?? null;
  const environment = trusted
    ? (options.publisherEnvironment ?? packageInfo.environment ?? null)
    : null;
  if (trusted && !workflow && packageInfo.workflow_candidates?.length > 1) {
    return {
      ...basePlan(inspection, packageInfo, []),
      skipped_reason: `several workflows publish to ${packageInfo.registry} (${packageInfo.workflow_candidates.join(", ")}); pass --workflow <file> to choose the trusted publisher`,
    };
  }
  if (
    trusted &&
    (!workflow ||
      (options.addPublishJob &&
        !packageInfo.workflow &&
        !packageInfo.workflow_candidates?.length))
  ) {
    return {
      ...basePlan(inspection, packageInfo, [
        {
          id: "add-publishing-workflow",
          title: "Offer a publishing job in a reviewed pull request",
          kind: "manual",
          description:
            "Add the missing publishing job to the workflow used by the other registries, on a new branch and pull request. Review and merge it, then re-run setup to attach the trusted publisher.",
          confirm: true,
        },
      ]),
      skipped_reason: `no workflow publishes ${packageInfo.name} to ${packageInfo.registry}; CI releases will not reach it; add a publishing job or pass --workflow <file> before attaching a trusted publisher`,
    };
  }
  // Account scans and library callers can choose a target after probing.
  if (trusted && (options.workflow || options.publisherEnvironment)) {
    packageInfo = { ...packageInfo };
    applyPublisherTarget(packageInfo, options);
    if (
      packageInfo.publisher_settings_verified !== undefined ||
      packageInfo.configured_publishers
    ) {
      verifyPublisherSettings(packageInfo, inspection.repository);
    }
  }
  if (
    packageInfo.registry === "npm" &&
    packageInfo.publisher_validation === "expired"
  ) {
    return {
      ...basePlan(inspection, packageInfo, []),
      skipped_reason:
        "Blocked: Matching npm publisher expired. Verify current settings before releasing.",
    };
  }
  const context = {
    directory: packageDirectory(packageInfo.manifest),
    slug,
    workflow,
    environment,
    verifyRelease: Boolean(options.verifyRelease),
    trustNpm: options.environment?.trustNpm,
    manual: Boolean(options.manual),
  };
  const mode = setupMode(packageInfo);
  let steps = FLOWS.get(packageInfo.registry)(packageInfo, context);
  if (mode === "complete") {
    steps = [];
  } else if (mode === "attach") {
    steps = steps.filter((item) => !BOOTSTRAP_CONDITIONS.has(item.when));
  } else if (mode === "repair") {
    steps = repairSteps(
      packageInfo,
      context,
      packageInfo.exists_on_registry !== true
        ? steps
        : steps.filter((item) => !BOOTSTRAP_CONDITIONS.has(item.when)),
    );
  }
  if (!options.deleteTokenSecrets) {
    steps = steps.filter(
      (step) =>
        !["confirm-oidc-cleanup", "delete-token-secret"].includes(step.id),
    );
  }
  if (options.migrate && packageInfo.registry !== "nuget") {
    steps = steps.filter(
      (step) =>
        ![
          "audit-token-secrets",
          "confirm-oidc-cleanup",
          "delete-token-secret",
        ].includes(step.id),
    );
    steps.push({
      id: "cleanup-migrated-secrets",
      title: "Verify OIDC publication and report fallback secrets",
      kind: "api",
      confirm: true,
      description:
        "Read the default-branch workflows and successful publishing steps at its current commit. Retain token secrets and expiry metadata for fallback by default. With --delete-token-secrets, delete repository secrets only after verification and proof of non-use; delete organization secrets only after a complete fresh scan proves no remaining consumer.",
    });
  }
  if (options.ref) {
    const ref = bootstrapRef(options.ref);
    const fetch = steps.find((step) => step.id === "fetch-default-branch");
    if (fetch) {
      fetch.command.args = ["fetch", "origin", ref];
      fetch.title = `Fetch bootstrap ref ${ref}`;
    }
  }
  if (packageInfo.npm_build_hooks?.length) {
    const sign = steps.findIndex((s) => s.id === "check-sign-in");
    if (sign >= 0 && steps.some((s) => s.id === "prepare-worktree")) {
      const [check] = steps.splice(sign, 1);
      steps.splice(
        steps.findIndex((s) => s.id === "prepare-worktree") + 1,
        0,
        check,
      );
    }
  }
  // A scoped package plan may only configure its own deployment.
  const pages = inspection.repository.pages_workflow;
  if (
    slug &&
    pages &&
    (!options.scoped || pages === (options.workflow ?? packageInfo.workflow))
  ) {
    steps = steps.concat(pagesSteps(slug, pages));
  }
  const plan = basePlan(inspection, packageInfo, steps);
  if (
    packageInfo.authentication_gate &&
    !packageInfo.authentication_gate.ineffective
  ) {
    plan.credential_policy.description += ` ${guidance(packageInfo, environment, workflow)}`;
  }
  if (mode) {
    plan.mode = mode;
  }
  const prerequisites = planPrerequisites(
    plan,
    options.environment,
    options.browser,
  );
  if (prerequisites.length > 0) {
    plan.prerequisites = prerequisites;
  }
  if (slug && workflow && trusted) {
    plan.trusted_publisher = {
      provider: "github-actions",
      organization: github_owner,
      repository: github_repository,
      workflow,
    };
    if (environment) {
      plan.trusted_publisher.environment = environment;
    }
    if (packageInfo.registry === "pypi") {
      plan.trusted_publisher.project = packageInfo.name;
    }
  }
  applyPython(plan, options.environment?.python);
  return plan;
}

/**
 * Chooses a setup mode using both package-level and exact-version evidence.
 */
export function planMode(packageInfo) {
  const mode = setupMode(packageInfo);
  return mode === "repair" ? mode : (versionPlanMode(packageInfo) ?? mode);
}

function versionPlanMode(packageInfo) {
  if (packageInfo.version_state === "processing") {
    return "unknown-version";
  }
  if (
    packageInfo.version_state === "manifest-version-unknown" &&
    packageInfo.registry_state_reason !==
      "exact-version lookup is unsupported for this provider"
  ) {
    return "unknown-version";
  }
  if (
    packageInfo.exists_on_registry === true &&
    packageInfo.manifest_version_exists === false
  ) {
    return packageInfo.version_state === "stale-manifest-version"
      ? "stale-version"
      : "release";
  }
  return null;
}

function setupMode(packageInfo) {
  if (
    packageInfo.repository_mismatches?.length ||
    (packageInfo.publisher_settings_verified === false &&
      packageInfo.configured_publishers?.length !== 0)
  ) {
    return "repair";
  }
  if (packageInfo.exists_on_registry === false) {
    return "bootstrap";
  }
  if (packageInfo.exists_on_registry !== true) {
    return null;
  }
  return (packageInfo.trusted_publishing === true &&
    !packageInfo.configured_publishers) ||
    packageInfo.publisher_settings_verified === true
    ? "complete"
    : "attach";
}

export function skippedReason(packageInfo) {
  const problems = packageInfo.problems ?? [];
  return problems.length > 0
    ? problems.join("; ")
    : "the manifest marks this package as not publishable";
}

export function packageDirectory(manifest) {
  const separator = manifest.lastIndexOf("/");
  return separator === -1 ? "." : manifest.slice(0, separator);
}
