import { parse } from "yaml";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { githubServices } from "./github.mjs";
import { probePackage } from "./registry-state.mjs";
import { repositorySlug } from "./repository-identity.mjs";
import { recoveryEvidence } from "./recovery-evidence.mjs";
import { triggerRelease } from "./release-trigger.mjs";

export async function recoverRelease(plan, options, version, authorize) {
  const item = plan.package;
  const slug = repositorySlug(plan.repository);
  const workflow =
    options.workflow ?? plan.trusted_publisher?.workflow ?? item.workflow;
  const rest =
    (await options.releaseGateway?.()) ?? githubServices(options).rest;
  const publisher = item.configured_publishers?.find(
    (p) => p.repository === slug && p.workflow === workflow,
  );
  const id = await triggerRelease(
    {
      slug,
      workflow,
      version,
      authorize,
      registry: item.registry,
      name: item.name,
      jobs: item.workflow_jobs ?? [],
      publisherId: publisher?.id,
      nugetReady: options.nugetReady,
    },
    {
      request: rest.request,
      sleep,
      parse: async (source) => {
        const local = await readFile(
          path.join(options.repository, ".github/workflows", workflow),
          "utf8",
        );
        if (
          local.replaceAll("\r\n", "\n") !== source.replaceAll("\r\n", "\n")
        ) {
          throw new Error(
            "Release blocked. Refresh the checkout to review the current workflow.",
          );
        }
        return parse(source);
      },
      log: (id) => rest.text(`/repos/${slug}/actions/jobs/${id}/logs`),
      probe: () =>
        recoveryEvidence(
          { ...item, slug, version },
          {
            request: rest.request,
            probe: () =>
              probePackage(
                { ...item, version },
                { ...options, slug, statusOnly: true, probeReads: new Map() },
              ),
          },
        ),
    },
  );
  console.log(
    `  ${version && item.registry !== "nuget" ? `Verified ${item.name}@${version} in` : "Following"} https://github.com/${slug}/actions/runs/${id}`,
  );
  return id;
}

export function planRecovery(plan, version, authorize) {
  const step = {
    id: "recover-release",
    title: `Verify release of ${plan.package.name}@${version}`,
    kind: "command",
    description: `${
      plan.repository &&
      repositorySlug(plan.repository)?.toLowerCase() ===
        "linksplatform/memory" &&
      plan.registry === "nuget"
        ? "Review before approval. Preflight and push are unknown. With waiting=true, new fragments can enqueue additional releases after recovery. "
        : ""
    }Check the current head, trigger the reviewed workflow and verify the exact public version.`,
    version,
    authorize,
  };
  plan.steps = plan.steps.filter(
    (s) =>
      ![
        "publish-container",
        "publish-version",
        "publish-tag",
        "verify-oidc-release",
        "rerun-release",
        "inspect-release-run",
        "read-release-failure",
        "trigger-release",
        "find-release-run",
        "watch-release",
        "wait-for-release",
      ].includes(s.id),
  );
  const index = plan.steps.findIndex(
    (s) =>
      (s.id === "wait-for-registry" &&
        plan.registry === "pypi" &&
        plan.package.exists_on_registry !== true) ||
      [
        "verify-central-publication",
        "verify-nuget-release",
        "verify-packagist-package",
        "verify-swift-release",
        "confirm-oidc-cleanup",
      ].includes(s.id),
  );
  for (const check of plan.steps) {
    if (check.id === "verify-swift-release") {
      check.tag = version.replace(/^v/, "");
    }
    if (check.id === "verify-central-publication" && check.coordinates) {
      check.coordinates.version = version;
    }
  }
  if (["packagist", "nuget", "maven-central"].includes(plan.registry)) {
    plan.package = { ...plan.package, version, expected_version: version };
  }
  plan.steps.splice(index < 0 ? plan.steps.length : index, 0, step);
}
