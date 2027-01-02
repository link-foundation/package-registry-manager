import { npmArtifact } from "./npm-consumer.mjs";

// Scope evidence to one job. Never forward log text or token claims.
export function npmJob(log, slug, pkg, run) {
  const lines = log
    .split(/\r?\n/)
    .map((line) =>
      line.replace(/^(?:\d{4}-\S+Z\s+)?(?:##\[error\])?/, "").trim(),
    );
  const tag = run.head_branch;
  const version = pkg.expected_version ?? pkg.version;
  const result = { exchange: "unknown", publish: "unknown" };
  const claim = (key) =>
    lines
      .filter((s) => s.startsWith(`OIDC claim ${key}: `))
      .map((s) => s.slice(key.length + 13));
  const matches = (key, value) =>
    claim(key).length === 1 && claim(key)[0] === value;
  if (
    !["push", "workflow_dispatch"].includes(run.event) ||
    !version ||
    ![version, `v${version}`].includes(tag)
  ) {
    return result;
  }
  if (lines.includes(`+ ${pkg.name}@${version}`)) {
    result.publish = "accepted";
  }
  result.bin_warnings = lines.flatMap(
    (line) =>
      /^npm warn publish "bin\[([\w.-]+)\]" .*removed$/.exec(line)?.slice(1) ??
      [],
  );
  const ref = `refs/tags/${tag}`;
  if (
    !matches("repository", slug) ||
    !matches(
      "workflow_ref",
      `${slug}/.github/workflows/${pkg.workflow}@${ref}`,
    ) ||
    !matches("ref", ref) ||
    (pkg.environment
      ? !matches("environment", pkg.environment)
      : claim("environment").length)
  ) {
    return result;
  }
  const rejected = lines.some(
    (s) =>
      s.startsWith(
        `the registry refused the trusted-publisher exchange for ${pkg.name}: `,
      ) && s.endsWith("(HTTP 404)"),
  );
  const accepted = lines.includes(
    `the registry accepted the trusted-publisher exchange for ${pkg.name}`,
  );
  if (accepted !== rejected) {
    result.exchange = accepted ? "accepted" : "http-404";
  }
  return result;
}

async function attemptEvidence(reader, slug, pkg, run, jobs) {
  const evidence = [];
  for (const job of jobs
    .filter((j) => j.id && /publish|npm|release/i.test(j.name))
    .slice(0, 8)) {
    const log = await reader.log(job.id);
    const item = npmJob(log || "", slug, pkg, run);
    if (
      item.exchange !== "unknown" ||
      item.publish === "accepted" ||
      item.bin_warnings?.length
    ) {
      evidence.push({
        ...item,
        job_id: job.id,
        failed: job.conclusion === "failure",
      });
    }
  }
  return evidence;
}

export async function npmRecovery(input, reader, pkg, release) {
  const { slug } = input;
  const { run } = release;
  const version = pkg.expected_version ?? pkg.version;
  const current = await attemptEvidence(
    reader,
    slug,
    pkg,
    run,
    release.jobs ?? [],
  );
  const evidence = { run_id: run.id, attempt: run.attempt, jobs: current };
  pkg.release_evidence ??= {};
  pkg.release_evidence.npm = evidence;

  const failures = current.filter((e) => e.exchange === "http-404");
  if (run.attempt > 1) {
    const previous = await reader
      .jobs({ ...run, run_attempt: run.attempt - 1 })
      .catch(() => []);
    evidence.previous_jobs = await attemptEvidence(
      reader,
      slug,
      pkg,
      run,
      previous,
    );
  }
  const observed = [...current, ...(evidence.previous_jobs ?? [])];
  const accepted = observed.some((e) => e.publish === "accepted");
  const custom = process.env.PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY;
  const artifact = await npmArtifact(
    pkg.name,
    version,
    {
      ...input,
      consumer: true,
    },
    undefined,
    custom?.replace(/\/$/, "") || undefined,
  );
  Object.assign(evidence, artifact);
  const exchange = current.some((e) => e.exchange === "accepted");
  evidence.exchange_verified = exchange && !failures.length;
  if (run.conclusion === "failure") {
    pkg.action =
      "Verify the failed job, publisher and public version before any retry.";
  }
  if (
    failures.length ||
    evidence.previous_jobs?.some((e) => e.exchange === "http-404")
  ) {
    // Include tags. A branch-filtered workflow history misses later releases.
    const runs = await reader
      .workflowRuns(pkg.workflow, undefined)
      .catch(() => null);
    const selected = runs?.find((r) => r.id === run.id);
    const recent = runs?.filter(
      (r) =>
        r.path === `.github/workflows/${pkg.workflow}` &&
        ["push", "workflow_dispatch"].includes(r.event),
    );
    const later = recent?.filter((r) => r.created_at > run.created_at);
    const success = later?.find(
      (r) => r.conclusion === "success" && r.status === "completed",
    );
    if (success) {
      evidence.later_successful_run = success.id;
    }
    evidence.history_checked = Boolean(
      selected &&
      selected.run_attempt === run.attempt &&
      selected.head_sha === run.head_sha &&
      selected.created_at === run.created_at &&
      run.created_at,
    );
    const live =
      pkg.registry_settings?.source === "live" &&
      pkg.publisher_settings_verified;
    const latestFailure =
      evidence.history_checked &&
      recent[0]?.id === run.id &&
      selected.head_branch === run.head_branch &&
      selected.status === "completed" &&
      run.status === "completed" &&
      /^[a-f0-9]{40}$/.test(run.head_sha) &&
      !later.length &&
      selected.conclusion === "failure" &&
      !accepted &&
      failures.length === 1 &&
      run.attempt === 1 &&
      failures[0].failed &&
      !exchange &&
      live;
    if (latestFailure) {
      const ref = encodeURIComponent(`refs/tags/${run.head_branch}`);
      const tag = await reader
        .read(`/repos/${slug}/commits/${ref}`)
        .catch(() => null);
      evidence.tag_matches = tag ? tag.sha === run.head_sha : null;
    }
    const canRetry =
      latestFailure &&
      evidence.tag_matches === true &&
      pkg.publisher_validation === "validated" &&
      pkg.expected_version_exists === false &&
      artifact.version_absent === true;
    pkg.action = success
      ? `Inspect later successful workflow run ${success.id} before any retry. Do not replace the publisher.`
      : canRetry
        ? `After confirming the tag still points to ${run.head_sha}, retry only failed job ${failures[0].job_id} on existing tag ${run.head_branch}.`
        : "Check current npm validation and expiry and later releases. A 404 alone does not justify replacement or retry.";
    if (
      latestFailure &&
      evidence.tag_matches === true &&
      pkg.publisher_validation === "expired"
    ) {
      pkg.action =
        "Only with authorization, confirm the expired ID, revoke that exact ID and recreate the same claims and grants. Verify a new ID and the original tag publication within two days.";
    }
    if (failures.length && pkg.readiness?.state === "verified") {
      pkg.readiness.state = "conflict";
    }
  }
  if (
    accepted ||
    artifact.version_visible ||
    pkg.expected_version_exists === true
  ) {
    pkg.action = artifact.publicly_installable
      ? "Consumer install succeeded with scripts disabled. Do not republish."
      : "Retry public reads with backoff before another write. Do not republish.";
  } else if (exchange) {
    pkg.action =
      "Exchange accepted. Check publication and visibility before another write.";
  }
  if (observed.some((e) => e.bin_warnings?.length)) {
    pkg.action +=
      " npm warned about bin removal. Check the installed links and test the CLI in a trusted environment.";
  }
  if (
    failures.length &&
    ["conflict", "expired"].includes(pkg.readiness?.state)
  ) {
    pkg.readiness.action = pkg.action;
  }
}
