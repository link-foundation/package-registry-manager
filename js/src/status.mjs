import {
  failedPublishingJob,
  nugetAuthenticationBlocked,
  nugetUserState,
} from "./release-runs.mjs";
import { mapRegistryPackages } from "./request-policy.mjs";
import { exclusion, readiness, summarizeReadiness } from "./readiness.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { repositorySlug } from "./repository-identity.mjs";
import { probePackage } from "./registry-state.mjs";
const execute = promisify(execFile);
export const STATUS_RUN_FIELDS =
  "databaseId,status,conclusion,url,headSha,headBranch,event,createdAt,updatedAt";
export const STATUS_DETAIL_FIELDS = `${STATUS_RUN_FIELDS},jobs`;
const FAILED_CONCLUSIONS = new Set([
  "action_required",
  "cancelled",
  "failure",
  "startup_failure",
  "timed_out",
]);
const RELEASE_BRANCH =
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PUBLISHABLE_STATES = new Set(["published"]);
/** A release tag branch such as `v1.25.1` also names the version it publishes. */
export function releaseVersionFromBranch(branch) {
  return RELEASE_BRANCH.test(branch ?? "") ? branch.replace(/^v/, "") : null;
}
export function runState(run) {
  if (!run) {
    return "missing";
  }
  if (run.status && run.status !== "completed") {
    return "running";
  }
  if (FAILED_CONCLUSIONS.has(run.conclusion)) {
    return "failed";
  }
  return run.conclusion === "success" ? "succeeded" : "completed";
}
/** Keep only push/manual runs on the default branch or a release tag. */
export function eligibleStatusRuns(runs, branch) {
  const unique = new Map();
  for (const run of runs) {
    if (!["push", "workflow_dispatch"].includes(run.event)) {
      continue;
    }
    const head = run.headBranch ?? run.head_branch;
    if (branch && head !== branch && !RELEASE_BRANCH.test(head ?? "")) {
      continue;
    }
    unique.set(run.databaseId ?? run.id, run);
  }
  return [...unique.values()].sort(
    (left, right) =>
      String(right.createdAt ?? right.created_at).localeCompare(
        String(left.createdAt ?? left.created_at),
      ) ||
      Number(right.databaseId ?? right.id) - Number(left.databaseId ?? left.id),
  );
}
/** Run gh without throwing, so a status report can retain partial evidence. */
export async function captureGh({ command: { program, args }, cwd = "." }) {
  try {
    const { stdout } = await execute(program, args, {
      cwd,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout };
  } catch (error) {
    return {
      code: typeof error.code === "number" ? error.code : 1,
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? error.message,
    };
  }
}
export async function readDefaultBranch({ slug, capture = captureGh }) {
  const result = await capture({
    command: {
      program: "gh",
      args: ["api", `repos/${slug}`, "--jq", ".default_branch"],
    },
  });
  const branch = String(result.stdout ?? "").trim();
  return result.code === 0 &&
    branch &&
    !branch.startsWith("-") &&
    !/[\s:]/.test(branch)
    ? branch
    : null;
}
function normalizedRun(run) {
  if (!run) {
    return null;
  }
  return {
    id: Number(run.databaseId ?? run.id),
    status: run.status ?? "unknown",
    conclusion: run.conclusion ?? null,
    url: run.url ?? run.html_url ?? null,
    head_sha: run.headSha ?? run.head_sha ?? null,
    head_branch: run.headBranch ?? run.head_branch ?? null,
    event: run.event ?? null,
    created_at: run.createdAt ?? run.created_at ?? null,
    updated_at: run.updatedAt ?? run.updated_at ?? null,
  };
}
function summarizedSteps(steps) {
  return (steps ?? []).map((step) => ({
    name: step.name,
    status: step.status,
    conclusion: step.conclusion,
    number: step.number,
  }));
}
function summarizedJobs(jobs) {
  return (jobs ?? []).map((job) => ({
    id: Number(job.databaseId ?? job.id),
    name: job.name,
    status: job.status,
    conclusion: job.conclusion,
    url: job.url ?? job.html_url ?? null,
    started_at: job.startedAt ?? null,
    completed_at: job.completedAt ?? null,
    failed_steps: (job.steps ?? [])
      .filter((step) => step.conclusion === "failure")
      .map((step) => step.name),
    steps: summarizedSteps(job.steps),
  }));
}
async function listRuns({ slug, workflow, capture }) {
  const result = await capture({
    command: {
      program: "gh",
      args: [
        "run",
        "list",
        "--repo",
        slug,
        "--workflow",
        workflow,
        "--limit",
        "100",
        "--json",
        STATUS_RUN_FIELDS,
      ],
    },
    cwd: ".",
  });
  if (result.code !== 0) {
    return {
      error: `could not list release workflow runs${
        result.stderr ? `: ${String(result.stderr).trim()}` : ""
      }`,
    };
  }
  try {
    return { runs: JSON.parse(String(result.stdout || "[]")) };
  } catch {
    return { error: "gh returned invalid release run history" };
  }
}
async function readRun({ slug, runId, capture }) {
  const result = await capture({
    command: {
      program: "gh",
      args: [
        "run",
        "view",
        String(runId),
        "--repo",
        slug,
        "--json",
        STATUS_DETAIL_FIELDS,
      ],
    },
    cwd: ".",
  });
  if (result.code !== 0) {
    return {
      error: `could not read release run ${runId}${
        result.stderr ? `: ${String(result.stderr).trim()}` : ""
      }`,
    };
  }
  try {
    const details = JSON.parse(String(result.stdout || "{}"));
    return {
      run: normalizedRun({
        ...details,
        databaseId: details.databaseId ?? runId,
      }),
      jobs: details.jobs ?? [],
    };
  } catch {
    return { error: `gh returned invalid details for release run ${runId}` };
  }
}
function releaseRecord({ workflow, branch, run, jobs = [], error }) {
  const summarized = summarizedJobs(jobs);
  return {
    workflow,
    default_branch: branch ?? null,
    state: error ? "unavailable" : runState(run),
    run: normalizedRun(run),
    jobs: summarized,
    active_jobs: summarized.filter(
      (job) => job.status && job.status !== "completed",
    ),
    failed_jobs: summarized.filter((job) => job.conclusion === "failure"),
    completed_job_count: summarized.filter((job) => job.status === "completed")
      .length,
    job_count: summarized.length,
    publish_failure: failedPublishingJob(jobs),
    version: releaseVersionFromBranch(run?.headBranch ?? run?.head_branch),
    ...(error ? { error } : {}),
  };
}
/** Read the newest release run, or a specific run, with its live job state. */
export async function collectReleaseStatus(options) {
  const { slug, workflow, runId, capture = captureGh } = options;
  if (!slug) {
    return {
      workflow: workflow ?? null,
      default_branch: null,
      state: "unavailable",
      run: null,
      jobs: [],
      active_jobs: [],
      failed_jobs: [],
      completed_job_count: 0,
      job_count: 0,
      publish_failure: false,
      version: null,
      error: "repository has no GitHub origin",
    };
  }
  if (!workflow) {
    return {
      workflow: null,
      default_branch: null,
      state: "unavailable",
      run: null,
      jobs: [],
      active_jobs: [],
      failed_jobs: [],
      completed_job_count: 0,
      job_count: 0,
      publish_failure: false,
      version: null,
      error: "no release workflow was detected; pass --workflow <file>",
    };
  }
  const branch =
    options.branch === undefined && runId === undefined
      ? await readDefaultBranch({ slug, capture })
      : options.branch;
  if (!branch && runId === undefined) {
    return releaseRecord({
      workflow,
      branch,
      error: "Cannot resolve the default branch. Check repository access.",
    });
  }
  let selected = runId;
  if (selected === undefined) {
    const history = await listRuns({ slug, workflow, capture });
    if (history.error) {
      return releaseRecord({
        workflow,
        branch,
        error: history.error,
      });
    }
    const eligible = eligibleStatusRuns(history.runs, branch);
    selected = eligible[0]?.databaseId ?? eligible[0]?.id;
  }
  if (selected === undefined) {
    return releaseRecord({ workflow, branch });
  }
  const details = await readRun({ slug, runId: selected, capture });
  if (details.error) {
    return releaseRecord({ workflow, branch, error: details.error });
  }
  return releaseRecord({
    workflow,
    branch,
    run: details.run,
    jobs: details.jobs,
  });
}

/** Poll until a run appears and/or finishes; a failed run is returned as-is. */
export async function waitForReleaseStatus(options) {
  const {
    intervalMs = 5_000,
    timeoutMs = 30 * 60_000,
    sleep = (milliseconds) =>
      new Promise((resolve) => setTimeout(resolve, milliseconds)),
    onPoll,
  } = options;
  const started = Date.now();
  let runId = options.runId;
  let branch = options.branch;
  let previous;
  let failures = 0;
  for (;;) {
    let status = await collectReleaseStatus({ ...options, branch, runId });
    branch ??= status.default_branch;
    const transient =
      status.error &&
      /timeout|timed out|ECONNRESET|temporar|HTTP (?:429|5\d\d)|network is unreachable/i.test(
        status.error,
      );
    failures = transient ? failures + 1 : 0;
    if (status.run) {
      previous = status;
    }
    if (status.error && previous) {
      status = { ...previous, state: "unavailable", error: status.error };
    }
    onPoll?.(status);
    runId ??= status.run?.id;
    if (!transient && !["running", "missing"].includes(status.state)) {
      return { ...status, waited_ms: Date.now() - started };
    }
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) {
      return {
        ...status,
        wait_timeout: true,
        waited_ms: Date.now() - started,
      };
    }
    await sleep(
      Math.max(1, Math.min(intervalMs * 2 ** Math.min(failures, 4), remaining)),
    );
  }
}

// Docker Hub also returns 404 for images hidden from the current reader.
function confirmedAbsent({ registry, registry_state_reason: reason }, exists) {
  return exists === false && registry !== "docker-hub" && !reason;
}

const exactFields = [
  "version_commit",
  "version_provenance",
  "version_publisher",
  "version_trusted",
];

/**
 * Probe the version named by the release tag. A tag dispatch runs from the
 * release commit, so the checkout's manifest may still be one version behind.
 */
export async function addExpectedVersions(
  packages,
  expectedVersion,
  options = {},
) {
  const probe = options.probePackage ?? probePackage;
  return mapRegistryPackages(packages, async (packageInfo) => {
    let expected = expectedVersion ?? packageInfo.version ?? null;
    if (
      packageInfo.registry === "go-modules" &&
      expected &&
      /^\d/.test(expected)
    ) {
      expected = `v${expected}`;
    }
    const result = { ...packageInfo, expected_version: expected };
    if (exclusion(packageInfo) || !expected || options.offline) {
      return result;
    }
    if (packageInfo.version === expected && !options.refresh) {
      result.expected_version_exists =
        packageInfo.manifest_version_exists ??
        (confirmedAbsent(packageInfo, packageInfo.exists_on_registry)
          ? false
          : undefined);
      return result;
    }
    const sameVersion = packageInfo.version === expected;
    delete result.expected_version_exists;
    if (sameVersion) {
      for (const key of [
        "exists_on_registry",
        "manifest_version_exists",
        "version_state",
        "registry_state_reason",
        "latest_version",
        "version_evidence_url",
        "registry_http_status",
      ]) {
        delete result[key];
      }
    }
    if (options.refresh) {
      for (const key of [
        ...exactFields,
        "trusted_publishing",
        "latest_version",
      ]) {
        delete result[key];
      }
    }
    const errors = [];
    try {
      const state = await probe(
        { ...packageInfo, version: expected },
        {
          ...options,
          onError: (error) => {
            errors.push(error);
            options.onError?.(error);
          },
        },
      );
      if (options.refresh) {
        result.latest_version = state.latest_version;
        result.trusted_publishing =
          packageInfo.registry === "npm"
            ? state.version_trusted
            : state.trusted;
        for (const key of exactFields) {
          if (state[key] !== undefined) {
            result[key] = state[key];
          }
        }
      }
      if (sameVersion) {
        for (const key of [
          "manifest_version_exists",
          "version_state",
          "version_evidence_url",
          "registry_http_status",
        ]) {
          if (state[key] !== undefined) {
            result[key] = state[key];
          }
        }
      }
      if (state.exists !== undefined) {
        result.exists_on_registry = state.exists;
      }
      if (state.latest_version !== undefined) {
        result.latest_version = state.latest_version;
      }
      if (state.manifest_version_exists !== undefined) {
        result.expected_version_exists = state.manifest_version_exists;
      } else if (
        confirmedAbsent(
          { ...state, registry: packageInfo.registry },
          state.exists,
        )
      ) {
        result.expected_version_exists = false;
      }
      if (state.version_state !== undefined) {
        result.expected_version_state = state.version_state;
      }
      if (state.version_evidence_url !== undefined) {
        result.expected_version_evidence_url = state.version_evidence_url;
      }
      if (state.registry_state_reason !== undefined) {
        result.registry_state_reason = state.registry_state_reason;
      } else if (errors.length) {
        result.registry_state_reason = errors.at(-1).message;
      }
    } catch (error) {
      result.expected_version_error = error.message;
    }
    return result;
  });
}

// Job ids can be replaced by display names or prefixed by a reusable caller.
function matchingRelease(item, release) {
  if (release?.workflow && release.workflow !== item.workflow) {
    return null;
  }
  if (
    !release ||
    !release.jobs?.length ||
    (item.registry === "npm" &&
      typeof release.npm_versions?.[item.name] === "string")
  ) {
    return release;
  }
  if (nugetAuthenticationBlocked(item, release.jobs)) {
    return { ...release, state: "failed", authentication_blocked: true };
  }
  const names = [
    ...(item.workflow_jobs ?? []),
    ...(item.workflow_job_names ?? []),
  ].map((name) => name.toLowerCase());
  const matching = release.jobs.filter((job) => {
    const actual = job.name?.toLowerCase().split(" / ");
    return (
      actual &&
      names.some((name) => {
        const path = name.split(" / ");
        return (
          path.length === actual.length &&
          path.every(
            (part, index) =>
              actual[index] === part || actual[index].startsWith(`${part} (`),
          )
        );
      })
    );
  });
  const failed = matching.some((j) => FAILED_CONCLUSIONS.has(j.conclusion));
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

const ACTIONS = {
  published: "none",
  processing:
    "wait for npm to publish this version and its integrity metadata. Do not publish again",
  pending: "wait for the release workflow to finish",
  failed: "read the failed jobs, then retry the release",
  missing: "the release finished without this version; inspect its publish job",
  "not-published":
    "run the release workflow; this version is not on the registry",
  "not-publishable": "none",
  unknown: "look up the version on the registry and the release run",
};

/** Combine registry evidence with the release that should have produced it. */
export function packageStatuses(packages, release) {
  return packages.map((packageInfo) => {
    const related = matchingRelease(packageInfo, release);
    const reason = exclusion(packageInfo);
    const expected =
      packageInfo.expected_version ?? packageInfo.version ?? null;
    let state;
    if (!packageInfo.publishable) {
      state = "not-publishable";
    } else if (reason) {
      state = "excluded";
    } else if (
      (packageInfo.expected_version_state ?? packageInfo.version_state) ===
        "processing" &&
      !packageInfo.expected_version_exists
    ) {
      state = "processing";
    } else if (!expected || packageInfo.expected_version_exists === undefined) {
      state = "unknown";
    } else if (packageInfo.expected_version_exists === true) {
      state = "published";
    } else if (related?.state === "running" || related?.wait_timeout) {
      state = "pending";
    } else if (
      packageInfo.publish_operation === "stage" &&
      related?.state === "succeeded"
    ) {
      state = "staged";
    } else if (related?.state === "failed" && related.jobs?.length) {
      state = "failed";
    } else if (related?.state === "succeeded") {
      state = "missing";
    } else if (packageInfo.expected_version_exists === false) {
      state = "not-published";
    } else {
      state = "unknown";
    }
    return {
      ...packageInfo,
      expected_version: expected,
      state,
      action: related?.authentication_blocked
        ? "NuGet authentication check failed before push. Verify the publisher and effective NUGET_USER before resuming the saved release. Push authorization is unknown."
        : state === "excluded"
          ? reason
          : state === "staged"
            ? "check staging and approve public release"
            : ACTIONS[state],
      readiness: readiness(packageInfo),
      capabilities: {
        publisher_settings: ["npm", "crates-io", "pypi", "nuget"].includes(
          packageInfo.registry,
        ),
        publication: ["swiftpm", "go-modules"].includes(packageInfo.registry)
          ? "tag"
          : "registry",
      },
      workflow_intent: {
        workflow: packageInfo.workflow ?? null,
        policy: packageInfo.publishing_policy ?? null,
        operation: packageInfo.publish_operation ?? "direct",
      },
      registry_settings: {
        verified: packageInfo.publisher_settings_verified ?? null,
        source:
          packageInfo.publisher_settings_reason ===
          "recently confirmed npm publisher"
            ? "receipt"
            : packageInfo.configured_publishers
              ? "live"
              : "unknown",
      },
      release_evidence: {
        workflow: related?.workflow ?? null,
        job_state: related?.state ?? "unknown",
        trusted: packageInfo.trusted_publishing ?? null,
        version_exists: packageInfo.expected_version_exists ?? null,
      },
    };
  });
}

/** Choose the release workflow that covers the selected packages. */
export function selectStatusWorkflow(
  inspection,
  packages = inspection.packages,
) {
  const workflows = new Set(
    packages
      .filter((packageInfo) => packageInfo.publishable && packageInfo.workflow)
      .map((packageInfo) => packageInfo.workflow),
  );
  return workflows.size === 1 ? [...workflows][0] : null;
}

/** Aggregate per-repository status reports for account scans. */
export function summarizeReports(reports) {
  const summary = {
    repositories: reports.length,
    published: 0,
    pending: 0,
    missing: 0,
    failed: 0,
    "not-published": 0,
    "not-publishable": 0,
    unknown: 0,
    total: 0,
    publishable: 0,
    ok: true,
  };
  for (const report of reports) {
    for (const key of [
      "published",
      "pending",
      "missing",
      "failed",
      "not-published",
      "not-publishable",
      "unknown",
    ]) {
      summary[key] += report.summary[key] ?? 0;
    }
    for (const state of ["excluded", "staged", "processing"]) {
      if (report.summary[state]) {
        summary[state] = (summary[state] ?? 0) + report.summary[state];
      }
    }
    summary.total += report.summary.total;
    summary.publishable += report.summary.publishable;
    summary.ok &&= report.summary.ok;
  }
  summary.ok &&= summary.publishable > 0;
  return summary;
}

export function summarizeStatus(packages) {
  const counts = {};
  for (const packageInfo of packages) {
    counts[packageInfo.state] = (counts[packageInfo.state] ?? 0) + 1;
  }
  const publishable = packages.filter((item) => !exclusion(item));
  return {
    ...counts,
    total: packages.length,
    publishable: publishable.length,
    ok:
      publishable.length > 0 &&
      publishable.every((item) => PUBLISHABLE_STATES.has(item.state)),
  };
}

function packageLine(packageInfo, verbose) {
  const lines = [
    `- ${packageInfo.registry}: ${packageInfo.name} (${packageInfo.state})`,
  ];
  if (packageInfo.expected_version) {
    const manifest =
      packageInfo.version &&
      packageInfo.version !== packageInfo.expected_version
        ? `; manifest ${packageInfo.version}`
        : "";
    const present =
      packageInfo.expected_version_exists === true
        ? "published"
        : packageInfo.expected_version_exists === false
          ? "absent"
          : "unknown";
    lines.push(
      `  expected ${packageInfo.expected_version} (${present}${manifest})`,
    );
  }
  if (packageInfo.latest_version) {
    lines.push(`  registry latest: ${packageInfo.latest_version}`);
  }
  if (packageInfo.publishing_policy) {
    lines.push(`  authentication: ${packageInfo.publishing_policy}`);
  }
  if (packageInfo.trusted_publishing === true) {
    lines.push("  latest release: trusted publishing observed");
  }
  if (
    packageInfo.publisher_settings_verified &&
    packageInfo.configured_publishers
  ) {
    lines.push(
      packageInfo.registry_settings?.source === "receipt"
        ? "  publisher recorded in a recent receipt"
        : packageInfo.trusted_publishing === false
          ? "  publisher configured, not yet exercised"
          : "  publisher settings match",
    );
  }
  if (packageInfo.configured_publishers?.length === 0) {
    lines.push("  requested publisher not configured");
  }
  if (packageInfo.readiness) {
    const { state, workflow, action } = packageInfo.readiness;
    lines.push(
      `  publisher readiness: ${state} (${workflow ?? "unknown workflow"})`,
    );
    if (action !== "none") {
      lines.push(`  publisher next: ${action}`);
    }
  }
  if (packageInfo.publisher_settings_reason) {
    lines.push(`  settings: ${packageInfo.publisher_settings_reason}`);
  }
  if (packageInfo.registry_state_reason) {
    lines.push(`  registry state: ${packageInfo.registry_state_reason}`);
  }
  if (packageInfo.expected_version_error) {
    lines.push(`  registry error: ${packageInfo.expected_version_error}`);
  }
  if (packageInfo.action && packageInfo.action !== "none") {
    lines.push(`  next: ${packageInfo.action}`);
  }
  if (verbose) {
    const evidence =
      packageInfo.expected_version_evidence_url ??
      packageInfo.version_evidence_url ??
      packageInfo.registry_evidence_url;
    if (evidence) {
      lines.push(`  evidence: ${evidence}`);
    }
    for (const warning of packageInfo.warnings ?? []) {
      lines.push(`  warning: ${warning}`);
    }
  }
  return lines;
}

export function renderStatusText(report, options = {}) {
  const lines = [];
  const repository = report.repository;
  lines.push(`Repository: ${repository.name ?? repository.root}`);
  if (report.branch_protection) {
    lines.push(report.branch_protection.summary);
  }
  if (repository.root && repository.name) {
    lines.push(`  ${repository.root}`);
  }
  for (const release of report.releases?.length
    ? report.releases
    : [report.release]) {
    if (release.workflow) {
      lines.push(
        `Release: ${release.workflow}${
          release.default_branch
            ? ` (default branch ${release.default_branch})`
            : ""
        }`,
      );
    }
    if (release.error) {
      lines.push(`  error: ${release.error}`);
    }
    if (release.run) {
      const run = release.run;
      const where = run.head_branch ? ` on ${run.head_branch}` : "";
      lines.push(
        `  run ${run.id}: ${run.status}${
          run.conclusion ? ` (${run.conclusion})` : ""
        }${where}`,
      );
      if (run.url) {
        lines.push(`  ${run.url}`);
      }
      if (release.active_jobs.length) {
        lines.push(
          `  active jobs: ${release.active_jobs
            .map((job) => `${job.name} (${job.status})`)
            .join(", ")}`,
        );
      }
      if (release.failed_jobs.length) {
        lines.push(
          `  failed jobs: ${release.failed_jobs
            .map((job) => {
              const steps = job.failed_steps.length
                ? `: ${job.failed_steps.join(", ")}`
                : "";
              return `${job.name}${steps}`;
            })
            .join(", ")}`,
        );
      }
      if (release.publish_failure) {
        lines.push("  publish failure: yes");
      }
      lines.push(
        `  jobs: ${release.completed_job_count}/${release.job_count} completed`,
      );
      if (options.verbose) {
        for (const job of release.jobs) {
          lines.push(
            `    - ${job.name}: ${job.status}${
              job.conclusion ? ` (${job.conclusion})` : ""
            }`,
          );
        }
      }
    } else if (release.state === "missing") {
      lines.push("  no release run found yet");
    }
    if (release.wait_timeout) {
      lines.push("  wait timed out before the release finished");
    }
  }
  lines.push("Packages:");
  if (!report.packages.length) {
    lines.push("  no matching packages");
  }
  for (const packageInfo of report.packages) {
    lines.push(...packageLine(packageInfo, options.verbose));
  }
  const summary = report.summary;
  const states = [
    "published",
    "pending",
    "missing",
    "failed",
    "not-published",
    "unknown",
    "excluded",
    "staged",
    "processing",
  ]
    .filter((state) => summary[state])
    .map((state) => `${summary[state]} ${state}`);
  lines.push(
    `Summary: ${summary.publishable} publishable package(s); ${
      states.length ? states.join(", ") : "no state"
    }; ${summary.ok ? "all published" : "not all published"}`,
  );
  return `${lines.join("\n")}\n`;
}

/** Build the report shared by the CLI and its tests. */
export async function buildStatusReport(inspection, options = {}) {
  const filtered = inspection.packages.filter(
    (packageInfo) =>
      (!options.registries?.length ||
        options.registries.includes(packageInfo.registry)) &&
      (!options.package || packageInfo.name === options.package),
  );
  const release = options.release ?? { state: "unavailable" };
  const refreshes = new Map();
  const probeReads = new Map();
  const refresh = (pkg, opts) => {
    const key = JSON.stringify([pkg.registry, pkg.name, pkg.version]);
    if (!refreshes.has(key)) {
      refreshes.set(
        key,
        (async () => {
          let state;
          for (const ms of [0, 500, 1500]) {
            if (ms) {
              await (
                opts.sleep ??
                ((duration) =>
                  new Promise((resolve) => setTimeout(resolve, duration)))
              )(ms);
            }
            state = await (options.probeOptions?.probePackage ?? probePackage)(
              pkg,
              { ...opts, probeReads: new Map() },
            );
            if (
              state.manifest_version_exists !== false &&
              state.exists !== false &&
              !(
                pkg.registry === "npm" &&
                state.latest_version &&
                state.latest_version !== pkg.version
              )
            ) {
              break;
            }
          }
          return state;
        })(),
      );
    }
    return refreshes.get(key);
  };
  const statuses = await mapRegistryPackages(filtered, async (item) => {
    const current =
      options.releases?.find(
        (r) => r.workflow === (options.workflow ?? item.workflow),
      ) ?? (options.releases ? null : release);
    const byName = current?.npm_versions;

    const packages = options.expectedVersions
      ? await addExpectedVersions(
          [item],
          item.version_source === "--container-tag" ||
            (current?.workflow && current.workflow !== item.workflow)
            ? undefined
            : byName
              ? item.registry === "npm"
                ? byName[item.name]
                : undefined
              : current?.version,
          {
            ...options.probeOptions,
            probeReads,
            offline: options.offline ?? options.probeOptions?.offline,
            ...(options.wait && current?.state === "succeeded"
              ? { refresh: true, probePackage: refresh }
              : {}),
          },
        )
      : [item];
    if (
      byName &&
      item.registry === "npm" &&
      (!Object.hasOwn(byName, item.name) || !byName[item.name])
    ) {
      delete packages[0].expected_version_exists;
      for (const key of ["trusted_publishing", ...exactFields]) {
        delete packages[0][key];
      }
      packages[0].registry_state_reason =
        "No exact npm publication in this run. Check the successful publishing job log.";
    }
    if (
      !options.offline &&
      !options.probeOptions?.offline &&
      nugetAuthenticationBlocked(item, current?.jobs ?? [])
    ) {
      packages[0] = {
        ...packages[0],
        nuget_user_state: await nugetUserState(
          item,
          repositorySlug(inspection.repository),
          options,
        ),
      };
    }
    return packageStatuses(packages, current)[0];
  });
  return {
    schema_version: 1,
    repository: {
      root: inspection.repository.root,
      name: repositorySlug(inspection.repository),
    },
    release,
    ...(options.releases ? { releases: options.releases } : {}),
    readiness: summarizeReadiness(statuses),
    packages: statuses,
    summary: summarizeStatus(statuses),
  };
}
