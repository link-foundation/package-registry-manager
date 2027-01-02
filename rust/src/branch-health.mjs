import { npmRecovery } from "./npm-recovery.mjs";
import { centralRecovery } from "./central-recovery.mjs";
import { cachedRead, releaseChain, uploadMethods } from "./nuget-proof.mjs";

export function auditVerdict(job, log = "") {
  if (/inventory only/i.test(job.name)) {
    return "inventory-only";
  }
  if (job.conclusion === "skipped") {
    return "skipped";
  }
  if (/\b429\b|rate limit/i.test(log)) {
    return "rate-limited";
  }
  if (
    /(?:missing|not set|unavailable).*CONAN_AUDIT_PROVIDER_TOKEN_|CONAN_AUDIT_PROVIDER_TOKEN_\w+.*(?:missing|not set)/i.test(
      log,
    )
  ) {
    return "missing-token";
  }
  if (/activation pending|not activated|confirm your email/i.test(log)) {
    return "activation-pending";
  }
  if (
    /missing-curation|does not have JFrog Curation|\b404\b.*\/catalog\/api\/v0\/public\/graphql/i.test(
      log,
    )
  ) {
    return "curation-unavailable";
  }
  if (/\b40[13]\b|access denied|forbidden/i.test(log)) {
    return "access-denied";
  }
  if (
    /\b[1-9]\d* vulnerabilities found|\bCVE-\d{4}-\d+\b.*(?:affected|vulnerable)/i.test(
      log,
    )
  ) {
    return "findings";
  }
  const scan = job.steps?.find((step) =>
    /conan audit|audit all build and runtime|provider scan/i.test(step.name),
  );
  if (scan?.conclusion === "skipped") {
    return "inventory-only";
  }
  return job.conclusion === "success" && scan?.conclusion === "success"
    ? "completed"
    : "unavailable";
}

export function branchReader(github, slug, cache = new Map()) {
  const read = (url) => cachedRead(cache, url, () => github.rest.request(url));
  const log = (id) =>
    cachedRead(cache, `log:${slug}:${id}`, () =>
      github.runs.jobLog(slug, id),
    ).catch(() => "");
  const history = (branch, event) =>
    cachedRead(cache, `runs:${slug}:${branch}:${event}`, () =>
      github.runs.list(slug, { branch, event, limit: 100 }),
    );
  const workflowRuns = (workflow, branch) =>
    cachedRead(cache, `workflow:${slug}:${branch}:${workflow}`, () =>
      github.runs.list(slug, { workflow, branch, limit: 100 }),
    );
  const jobs = (run) =>
    cachedRead(cache, `jobs:${slug}:${run.id}:${run.run_attempt}`, () =>
      github.runs.jobs(slug, run.id, { attempt: run.run_attempt }),
    );
  return { read, log, history, jobs, workflowRuns };
}

export async function ciHealth({ reader, slug, branch, tip, releases = [] }) {
  const latest = new Map();
  const runs = await reader.history(branch);
  const paths = new Set(releases.map((r) => r.workflow));
  for (const run of runs) {
    if (
      run.head_branch !== branch ||
      !["push", "workflow_dispatch", "schedule", "workflow_run"].includes(
        run.event,
      )
    ) {
      continue;
    }
    const workflow = run.path?.split("/").at(-1) ?? run.name;
    if (!latest.has(workflow)) {
      latest.set(workflow, run);
    }
  }
  const checks = [];
  for (const [workflow, run] of [...latest].slice(0, 30)) {
    const release = paths.has(workflow);
    const result = {
      workflow,
      kind: release ? "release" : "independent",
      run_id: run.id,
      attempt: run.run_attempt,
      sha: run.head_sha,
      state: run.conclusion ?? run.status,
      jobs: [],
    };
    checks.push(result);
    if (run.conclusion !== "failure") {
      continue;
    }
    const record = releases.find(
      (r) => r.run?.id === run.id && r.run.attempt === run.run_attempt,
    );
    const jobs = record?.jobs?.length
      ? record.jobs
      : await reader.jobs(run).catch(() => null);
    if (!jobs) {
      result.job_evidence = "unavailable";
      continue;
    }
    for (const job of jobs.filter((j) =>
      ["failure", "skipped"].includes(j.conclusion),
    )) {
      const item = { name: job.name, id: job.id, state: job.conclusion };
      if (/inventory only|provider audit|conan audit/i.test(job.name)) {
        item.audit = auditVerdict(
          job,
          job.conclusion === "failure" ? await reader.log(job.id) : "",
        );
      }
      if (
        release &&
        job.conclusion === "failure" &&
        /verify npm (?:trusted publisher|access)|npm.*preflight/i.test(job.name)
      ) {
        const log = await reader.log(job.id).catch(() => null);
        if (
          /\[cause\]:.*HTTP 404/i.test(log) &&
          /at token .*npm-identity|token exchange/i.test(log)
        ) {
          item.cause = "npm-token-exchange-http-404";
          item.publisher_settings = "unknown";
        }
      }
      result.jobs.push(item);
    }
  }
  // PR-only inventory cannot satisfy the main-branch provider gate.
  const inventory = [];
  const seen = new Set();
  const auditPaths = new Set(
    checks
      .filter((check) => check.jobs.some((job) => job.audit))
      .map((check) => check.workflow),
  );
  const inspectPR = auditPaths.size > 0;
  const pullRequests =
    inspectPR && !runs.some((r) => r.event === "pull_request")
      ? await reader.history(undefined, "pull_request").catch(() => [])
      : runs;
  for (const run of pullRequests) {
    if (
      run.event !== "pull_request" ||
      !auditPaths.has(run.path?.split("/").at(-1)) ||
      seen.has(run.path) ||
      seen.size >= 3
    ) {
      continue;
    }
    seen.add(run.path);
    const jobs = await reader.jobs(run).catch(() => []);
    for (const job of jobs.filter((j) => /inventory only/i.test(j.name))) {
      inventory.push({
        run_id: run.id,
        sha: run.head_sha,
        workflow: run.path,
        job: job.id,
        state: job.conclusion,
        audit: "inventory-only",
      });
    }
  }
  const onTip = runs.filter(
    (r) =>
      r.head_sha === tip &&
      r.event !== "pull_request" &&
      r.head_branch === branch,
  );
  let tipState = onTip.length
    ? onTip.every((r) => r.conclusion === "skipped")
      ? "skipped"
      : "checks"
    : "no-checks";
  if (!onTip.length) {
    const result = await reader
      .read(`/repos/${slug}/commits/${tip}/check-runs?per_page=100`)
      .catch(() => null);
    tipState = !Array.isArray(result?.check_runs)
      ? "unknown"
      : result.total_count === 0
        ? "no-checks"
        : result.check_runs.length &&
            result.check_runs.every((c) => c.conclusion === "skipped") &&
            result.total_count === result.check_runs.length
          ? "skipped"
          : "checks";
  }
  return {
    branch,
    sha: tip,
    tip: tipState,
    pull_request_inventory: inventory,
    checks,
    limited: runs.length === 100 || latest.size > 30,
  };
}

export async function artifactEvidence({
  github,
  reader,
  slug,
  branch,
  tip,
  pkg,
  runId,
  verifyPublic,
}) {
  const workflow = pkg.workflow;
  if (!workflow || !(pkg.expected_version ?? pkg.version)) {
    return null;
  }
  const list = await reader.workflowRuns(workflow, branch);
  const run = list.find(
    (r) =>
      (!runId || r.id === Number(runId)) &&
      (!r.path || r.path.split("/").at(-1) === workflow) &&
      r.head_branch === branch &&
      ["push", "workflow_dispatch"].includes(r.event) &&
      r.conclusion === "success" &&
      r.status === "completed",
  );
  if (!run) {
    return null;
  }
  const chain = await releaseChain({
    slug,
    workflow,
    tip,
    trigger: run.head_sha,
    pkg,
    read: reader.read,
  });
  if (!chain) {
    return null;
  }
  const jobs = await reader.jobs(run);
  const methods = [];
  for (const j of jobs.filter(
    (j) =>
      j.conclusion === "success" &&
      /publish.*nuget|nuget.*publish|^publish$|push package/i.test(j.name),
  )) {
    const source = await reader.log(j.id);
    if (
      !source ||
      /already exists|conflict|skipping duplicate|login failed/i.test(source)
    ) {
      return null;
    }
    methods.push(...uploadMethods(source, pkg, j));
  }
  if (
    !methods.length ||
    new Set(methods.map((m) => m.selected_method)).size !== 1
  ) {
    return null;
  }
  const method = methods[0];
  if (!(await verifyPublic(pkg, method.version))) {
    return null;
  }
  const fresh = await github.rest.request(
    `/repos/${slug}/commits/${encodeURIComponent(branch)}`,
  );
  const attempt = await github.runs.get(slug, run.id);
  if (
    fresh.sha !== tip ||
    attempt.head_sha !== run.head_sha ||
    attempt.run_attempt !== run.run_attempt ||
    attempt.status !== "completed" ||
    attempt.conclusion !== "success"
  ) {
    return null;
  }
  return {
    run_id: run.id,
    attempt: run.run_attempt,
    sha: run.head_sha,
    head_sha: tip,
    fresh_head: tip === run.head_sha,
    release_commits: chain,
    public_download: "verified",
    ...method,
  };
}

// Only list metadata visible to this repository. A partial list cannot prove absence.
async function secretNames(rest, scope) {
  const names = new Set();
  for (let page = 1; ; page++) {
    const data = await rest.request(`${scope}?per_page=100&page=${page}`);
    if (!Array.isArray(data?.secrets)) {
      return null;
    }
    const before = names.size;
    for (const secret of data.secrets) {
      if (!secret?.name || typeof secret.name !== "string") {
        return null;
      }
      names.add(secret.name.toUpperCase());
    }
    if (names.size === data.total_count) {
      return names;
    }
    if (
      names.size === before ||
      !Number.isInteger(data.total_count) ||
      names.size > data.total_count
    ) {
      return null;
    }
  }
}

async function resolveFallbacks({ report, slug }, github) {
  const cache = new Map();
  const root = `/repos/${slug}`;
  for (const pkg of report.packages ?? []) {
    if (!pkg.token_fallbacks?.length) {
      continue;
    }
    // A caller may reuse its inspection for a later offline report.
    pkg.token_fallbacks = pkg.token_fallbacks.map((f) => ({
      ...f,
      availability: "unknown",
      selected_method: "unknown",
    }));
    for (const fallback of pkg.token_fallbacks) {
      if (fallback.unresolved) {
        continue;
      }
      const scopes = [
        `${root}/actions/secrets`,
        `${root}/actions/organization-secrets`,
      ];
      if (fallback.environment) {
        scopes.unshift(
          `${root}/environments/${encodeURIComponent(fallback.environment)}/secrets`,
        );
      }
      let unknown = false;
      for (const scope of scopes) {
        const names = await cachedRead(cache, scope, () =>
          secretNames(github.rest, scope),
        ).catch(() => null);
        if (!names) {
          unknown = true;
        }
        if (names?.has(fallback.secret.toUpperCase())) {
          fallback.availability = "configured";
          fallback.selected_method = "token";
          break;
        }
      }
      if (!unknown && fallback.availability !== "configured") {
        fallback.availability = "absent";
        fallback.selected_method = "oidc";
      }
      if (fallback.gated) {
        const consumer = pkg.authentication_consumers?.find(
          (c) => c.workflow === fallback.workflow && c.job === fallback.job,
        );
        const state = consumer?.gate_state;
        fallback.selected_method =
          state === "enabled" && consumer.id_token
            ? "oidc"
            : ["disabled", "absent"].includes(state) &&
                fallback.availability === "configured"
              ? "token"
              : "unknown";
      }
    }
    const pending = pkg.token_fallbacks.filter(
      (f) => f.availability === "unknown",
    );
    pkg.warnings = (pkg.warnings ?? []).filter(
      (w) => !w.startsWith("Secret availability unknown."),
    );
    if (pending.length) {
      pkg.warnings.push(
        `Secret availability unknown. ${pending.map((f) => `${f.workflow}/${f.job}: ${f.policy}`).join(", ")}`,
      );
    }
  }
}

export async function branchEvidence(input, github, verifyPublic) {
  const { slug, report, health, verify, runId } = input;
  await resolveFallbacks(input, github);
  if (!health && !verify) {
    return report;
  }
  const reader = branchReader(github, slug);
  if (verify) {
    for (const pkg of report.packages ?? []) {
      if (pkg.registry !== "npm" || pkg.state === "excluded") {
        continue;
      }
      const record = (report.releases ?? [report.release]).find(
        (r) => r?.workflow === pkg.workflow && r.run?.id,
      );
      if (record) {
        await npmRecovery(input, reader, pkg, record);
      }
    }
    if (report.readiness) {
      const count = report.packages.filter(
        (p) => p.readiness?.state === "verified",
      ).length;
      report.readiness.verified = count;
      report.readiness.ok &&= count > 0 && count === report.readiness.total;
    }
  }
  const branch = (await reader.read(`/repos/${slug}`)).default_branch;
  const tip = (
    await reader.read(`/repos/${slug}/commits/${encodeURIComponent(branch)}`)
  ).sha;
  if (!branch || !tip) {
    throw new Error("Branch unavailable");
  }
  const context = { reader, slug, branch, tip };
  if (health) {
    report.ci_health = await ciHealth({
      ...context,
      releases: report.releases,
    }).catch(() => ({ state: "unavailable" }));
    const packages = (report.packages ?? []).filter(
      (p) => p.registry === "maven-central",
    );
    if (packages.length) {
      const { parse } = await (input.loadYaml?.() ?? import("yaml"));
      report.ci_health.central_recovery = await centralRecovery({
        ...context,
        github,
        packages,
        parse,
        fetch: input.fetch,
      });
      for (const recovery of report.ci_health.central_recovery) {
        const pkg = packages.find(
          (p) =>
            p.name === recovery.coordinate &&
            (p.expected_version ?? p.version) === recovery.version,
        );
        if (pkg && (recovery.action || recovery.reason)) {
          pkg.action = recovery.action ?? recovery.reason;
        }
      }
    }
  }
  if (verify) {
    for (const pkg of report.packages.filter((p) => p.registry === "nuget")) {
      const artifact = await artifactEvidence({
        ...context,
        github,
        pkg,
        runId,
        verifyPublic,
      }).catch(() => null);
      pkg.release_evidence ??= {};
      pkg.release_evidence.artifact = artifact ?? { status: "unverified" };
      if (artifact) {
        pkg.release_evidence.trusted =
          artifact.selected_method === "trusted-publishing";
        pkg.nuget_preflight = { ...pkg.nuget_preflight, push: "success" };
      }
    }
  }
  return report;
}
