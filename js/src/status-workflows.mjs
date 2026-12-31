import { providerOperation } from "./provider-driver.mjs";
import { githubServices } from "./github.mjs";
import { distributionEvidence } from "./distribution-evidence.mjs";
import { resolveRunVersions } from "./npm-release.mjs";
import { auditRepository } from "./repository-audit.mjs";
import { repositorySlug } from "./repository-identity.mjs";
import { exclusion } from "./readiness.mjs";
import {
  buildStatusReport,
  captureGh,
  collectReleaseStatus,
  readDefaultBranch,
  waitForReleaseStatus,
} from "./status.mjs";

/** Share the branch lookup and one run per selected workflow in both CLI modes. */
export async function workflowReport(inspection, options) {
  const slug = repositorySlug(inspection.repository);
  const workflows = [
    ...new Set(
      inspection.packages
        .filter(
          (item) =>
            (!exclusion(item) ||
              (item.registry === "npm" && item.publishable)) &&
            (!options.package || item.name === options.package) &&
            (!options.registries?.length ||
              options.registries.includes(item.registry)),
        )
        .map((item) => options.workflow ?? item.workflow)
        .filter(Boolean),
    ),
  ];
  if (options.runId && workflows.length > 1) {
    throw new Error(
      "--run requires one publishing workflow; select it with --workflow",
    );
  }
  const skipped = options.offline || options.noRelease;
  const branch =
    options.branch ??
    (!skipped && !options.runId && slug && workflows.length
      ? await readDefaultBranch({ slug, capture: options.capture })
      : null);
  const releases = [];
  for (const workflow of workflows) {
    const collect = options.wait ? waitForReleaseStatus : collectReleaseStatus;
    releases.push(
      skipped
        ? { state: "skipped", workflow, run: null, jobs: [] }
        : await collect({ ...options, slug, branch, workflow }),
    );
  }
  if (options.wait) {
    for (const record of releases) {
      const names = inspection.packages
        .filter(
          (p) =>
            p.registry === "npm" &&
            (!options.package || p.name === options.package) &&
            (options.workflow ?? p.workflow) === record.workflow,
        )
        .map((p) => p.name);
      await resolveRunVersions(
        record,
        names,
        slug,
        options.capture ?? captureGh,
      );
    }
  }
  const release = releases[0] ?? {
    state: skipped ? "skipped" : "unavailable",
    workflow: null,
    run: null,
    jobs: [],
  };
  const report = await buildStatusReport(inspection, {
    ...options,
    release,
    releases,
    expectedVersions: true,
    probeOptions: {
      ...options,
      slug,
      readCratesPublishers: undefined,
      readNpmPublishers: undefined,
    },
  });
  if (!skipped && slug && !options.capture) {
    await distributionEvidence(
      inspection.repository.root,
      slug,
      report.packages,
      releases,
    );
  }
  if (
    !skipped &&
    report.packages.length &&
    (!options.capture || options.github)
  ) {
    report.branch_protection = await auditRepository(inspection, {
      github: options.github,
      branch,
      selected: workflows,
      failed: releases
        .filter((r) => r.run?.conclusion === "failure")
        .map((r) => r.run.id),
    });
  }
  if (
    options.capabilities ||
    inspection.integrations?.some((i) => i.kind === "jfrog") ||
    options.registries?.includes("conan") ||
    options.ciHealth ||
    options.registries?.length === 0
  ) {
    Object.assign(
      report,
      await providerOperation(
        {
          operation: "describe",
          slug: !options.offline ? slug : null,
          discoverTenant: !options.offline,
          root: inspection.repository.root,
          registries: options.registries,
          capabilities: options.capabilities,
          packages: report.packages,
        },
        options.github,
      ),
    );
  }
  if (
    slug &&
    !options.offline &&
    (options.ciHealth ||
      options.verifyRelease ||
      report.packages.some((p) => p.token_fallbacks?.length))
  ) {
    try {
      return await providerOperation(
        {
          operation: "status",
          report,
          slug,
          health: options.ciHealth,
          verify: options.verifyRelease && !options.noRelease,
          runId: options.runId,
        },
        options.github ?? githubServices(options),
      );
    } catch {
      if (options.ciHealth) {
        report.ci_health = { state: "unavailable" };
      }
    }
  }
  return report;
}
