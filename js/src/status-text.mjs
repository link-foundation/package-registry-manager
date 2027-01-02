function packageLine(packageInfo, verbose) {
  const lines = [
    `- ${packageInfo.registry}: ${packageInfo.name} (${packageInfo.state})`,
  ];
  if (packageInfo.release_evidence?.npm) {
    lines.push(
      `  npm evidence ${JSON.stringify(packageInfo.release_evidence.npm)}`,
    );
  }
  if (packageInfo.publisher_validation) {
    lines.push(`  npm validation ${packageInfo.publisher_validation}`);
  }
  if (packageInfo.release_evidence?.artifact) {
    lines.push(
      `  NuGet artifact ${JSON.stringify(
        packageInfo.release_evidence.artifact,
      )}`,
    );
  }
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
  for (const f of packageInfo.token_fallbacks ?? []) {
    lines.push(
      `  ${f.workflow}/${f.job}: ${f.secret} fallback ${f.availability}, selected method: ${f.selected_method}`,
    );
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
  if (packageInfo.authentication_gate) {
    lines.push(
      `  authentication: ${
        packageInfo.authentication_gate.selected_method ?? "unknown"
      }`,
    );
  }
  for (const e of packageInfo.authentication_evidence ?? []) {
    lines.push(`  ${e.job} exchange ${e.exchange}, upload ${e.upload}`);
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
  for (const item of [
    ...(report.provider_capabilities ?? []),
    ...(report.integrations ?? []),
  ]) {
    lines.push(JSON.stringify(item));
  }
  if (report.ci_health) {
    lines.push(`Branch CI ${JSON.stringify(report.ci_health)}`);
  }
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
  if (!report.packages.length && !report.integrations?.length) {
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
