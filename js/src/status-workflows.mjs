import { repositorySlug } from "./repository-identity.mjs";
import { exclusion } from "./readiness.mjs";
import {
  buildStatusReport,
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
        .filter((item) => !exclusion(item))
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
    (!skipped && slug && workflows.length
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
  const release = releases[0] ?? {
    state: skipped ? "skipped" : "unavailable",
    workflow: null,
    run: null,
    jobs: [],
  };
  return buildStatusReport(inspection, {
    ...options,
    release,
    releases,
    expectedVersions: true,
    probeOptions: {
      ...options,
      readCratesPublishers: undefined,
      readNpmPublishers: undefined,
    },
  });
}

// Job ids can be replaced by display names or prefixed by a reusable caller.
export function matchingRelease(item, release) {
  if (!release || !release.jobs?.length) {
    return release;
  }
  const names = [
    ...(item.workflow_jobs ?? []),
    ...(item.workflow_job_names ?? []),
  ].map((name) => name.toLowerCase());
  const matching = release.jobs.filter((job) =>
    job.name
      ?.toLowerCase()
      .split(" / ")
      .some((part) =>
        names.some((n) => part === n || part.startsWith(`${n} (`)),
      ),
  );
  const failed = matching.some((j) => j.conclusion === "failure");
  const succeeded = matching.some((j) => j.conclusion === "success");
  return {
    ...release,
    state: failed
      ? "failed"
      : succeeded
        ? "succeeded"
        : matching.some((j) => j.status !== "completed")
          ? "running"
          : "unknown",
    wait_timeout:
      release.wait_timeout && matching.some((j) => j.status !== "completed"),
  };
}
