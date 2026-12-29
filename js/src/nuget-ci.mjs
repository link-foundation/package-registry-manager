import { releaseChain, cachedRead, uploadMethods } from "./nuget-proof.mjs";
import {
  diagnoseAttempt,
  nugetStages,
  remediation,
} from "./nuget-evidence.mjs";
import { published } from "./release-runs.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { githubServices } from "./github.mjs";
import { repositorySlug } from "./repository-identity.mjs";
import { AUTH_FAILURE_PATTERNS } from "./publishing-policy.mjs";
import { fileURLToPath } from "node:url";

/** Job names (or reusable-call segments) whose skip would hide the release. */
export function requiredJobs(pkg = {}) {
  return [
    ...(pkg.workflow_jobs ?? []).map(
      (name, i) => pkg.workflow_job_names?.[i] || name,
    ),
    ...(pkg.workflow_callees ?? []).map((chain) => chain.split(" -> ").at(-1)),
  ].filter(Boolean);
}

/**
 * Failed or cancelled jobs always block. A skipped job blocks only when it is a
 * required release job (or when the required set is unknown); PR-only reviews
 * and unchanged-component jobs legitimately skip on a push to main.
 */
export function unmetJobs(jobs, required) {
  const matches = matchesJob;
  const unmet = jobs.filter(
    (job) =>
      job.conclusion !== "success" &&
      (job.conclusion !== "skipped" ||
        !required.length ||
        required.some((name) => matches(job, name))),
  );
  for (const name of new Set(required)) {
    if (!jobs.some((job) => matches(job, name))) {
      unmet.push({ name, conclusion: "missing" });
    }
  }
  return unmet;
}

function relevantJob(job, auth = false) {
  const pattern =
    /(?:^| \/ )publish(?:$| \()|publish.*nuget|nuget.*publish|publish package|push(?:to)?nuget|push package|nuget push/i;
  return [job, ...(job.steps ?? [])].some(
    (step) =>
      pattern.test(step.name) ||
      (auth &&
        /authenticate|api key authentication|nuget\/login/i.test(step.name)),
  );
}

/** Fresh main-revision CI, actual method and exact public consumers are separate gates. */
export async function verifyNugetRelease(session) {
  const github = session.options.github ?? githubServices(session.options);
  const slug = repositorySlug(session.plan.repository);
  const publisher = session.plan.trusted_publisher;
  const repo = await github.rest.request(`/repos/${slug}`);
  const revision = await github.rest.request(
    `/repos/${slug}/commits/${encodeURIComponent(repo.default_branch)}`,
  );
  const histories = await Promise.all(
    ["push", "workflow_dispatch"].map((event) =>
      github.runs.list(slug, {
        workflow: publisher.workflow,
        branch: repo.default_branch,
        event,
        limit: 100,
      }),
    ),
  );
  const runs = histories
    .flat()
    .filter(
      (run) =>
        run.head_branch === repo.default_branch &&
        ["push", "workflow_dispatch"].includes(run.event),
    )
    .sort((a, b) => b.id - a.id);
  const current = runs.find((run) => run.head_sha === revision.sha);
  const cache = session.options.evidenceCache ?? new Map();
  const selectedId = Number(session.values?.run_id);
  const candidate = runs.find(
    (r) =>
      (!selectedId || r.id === selectedId) &&
      r.status === "completed" &&
      r.conclusion === "success",
  );
  let chain = null;
  if (
    candidate &&
    candidate.head_sha !== revision.sha &&
    (!current || selectedId)
  ) {
    chain = await releaseChain({
      slug,
      workflow: publisher.workflow,
      tip: revision.sha,
      trigger: candidate.head_sha,
      pkg: session.plan.package,
      read: (url) => cachedRead(cache, url, () => github.rest.request(url)),
    });
  }
  const historical = chain?.length ? candidate : null;
  const failed = runs.find((run) => run.conclusion === "failure");
  const changes =
    session.options.recoveryChanges?.get(`${slug}:${publisher.workflow}`) ?? [];
  let result;
  async function inspectFailure(run, jobs) {
    const evidence = await diagnoseAttempt(github, slug, run, jobs);
    session.outcome = evidence;
    console.log(JSON.stringify({ nuget_ci: evidence }));
    if (evidence.current.package_verify === "failure") {
      throw new Error(remediation);
    }
    const actual = evidence.current.actual_workflow;
    if (actual && !session.verifiedNugetWorkflows?.has(actual)) {
      throw new Error(
        `Verify the exact NuGet policy for ${actual} before resuming.`,
      );
    }
  }
  if (
    !historical &&
    session.plan.package.manifest_version_exists !== true &&
    session.plan.package.expected_version_exists !== true &&
    !session.values?.run_id &&
    failed &&
    changes.length &&
    (!current || current.conclusion === "failure")
  ) {
    const jobs = await github.runs.jobs(slug, failed.id, {
      attempt: failed.run_attempt,
    });
    await inspectFailure(failed, jobs);
    if (jobs.some(published)) {
      throw new Error(
        "A successful upload may already exist. Inspect the public version before recovery.",
      );
    }
    const causal = [];
    const auth = new RegExp(AUTH_FAILURE_PATTERNS.nuget.join("|"), "i");
    for (const job of jobs.filter(
      (job) => job.conclusion === "failure" && relevantJob(job, true),
    )) {
      const stage = nugetStages([job]);
      if (
        job.steps?.length &&
        stage.exchange !== "failure" &&
        stage.authentication !== "failure"
      ) {
        continue;
      }
      const log = await github.runs.jobLog(slug, job.id);
      if (
        typeof log === "string" &&
        auth.test(log) &&
        /nuget|NuGet\/login/i.test(log)
      ) {
        causal.push(job.id);
      }
    }
    if (!causal.length) {
      throw new Error(
        "NuGet settings are verified but no causal authentication failure was established; unrelated CI was not restarted",
      );
    }
    if (failed.head_sha !== revision.sha && !current) {
      throw new Error(
        "No current run. Verify both saved-release policies and use setup --execute --recover-release VERSION for the selected workflow.",
      );
    }
    const fresh = await github.runs.get(slug, failed.id);
    if (
      fresh.run_attempt !== failed.run_attempt ||
      fresh.head_sha !== failed.head_sha ||
      fresh.status !== "completed" ||
      fresh.conclusion !== "failure"
    ) {
      throw new Error(
        "Release attempt changed. Resume monitoring without retrying.",
      );
    }
    result = await github.repair.verify({
      repo: slug,
      workflow: publisher.workflow,
      runId: failed.id,
      jobIds: causal,
      requiredPermissions: (session.plan.package.workflow_jobs ?? []).map(
        (job) => ({ job, permission: "id-token", level: "write" }),
      ),
      changes: [
        { kind: "setting", changed: true, verified: true },
        ...(failed.head_sha !== revision.sha
          ? [{ kind: "workflow", changed: true, verified: true }]
          : []),
      ],
      ...(failed.head_sha !== revision.sha
        ? {
            revision: { ref: repo.default_branch, sha: revision.sha },
            newRunId: current.id,
          }
        : {}),
      timeout: session.options.waitTimeoutMs ?? 600000,
    });
    console.log(JSON.stringify({ nuget_ci: result }));
    if (result.status !== "success") {
      throw new Error(
        `NuGet repaired CI remains ${result.status}; ${result.runUrl ?? failed.html_url}`,
      );
    }
  }
  const id =
    Number(session.values?.run_id) ||
    (result?.runId ?? current?.id ?? historical?.id);
  if (!id) {
    throw new Error(
      "NuGet current-main release has not executed; PR checks and settings readback do not verify publication",
    );
  }
  const deadline = Date.now() + (session.options.waitTimeoutMs ?? 600000);
  let run,
    queued = 0;
  for (;;) {
    session.options.signal?.throwIfAborted();
    const previous = run;
    try {
      run = await github.runs.get(slug, id);
    } catch (error) {
      if (error.name === "AbortError") {
        throw error;
      }
      session.outcome = {
        status: "unavailable",
        run_id: id,
        attempt: previous?.run_attempt ?? current?.run_attempt,
        sha: previous?.head_sha ?? revision.sha,
      };
      throw new Error(
        `NuGet monitoring unavailable. Resume with status --run ${id} --wait. Do not redispatch.`,
        { cause: error },
      );
    }
    if (
      run.id !== id ||
      run.head_sha !== (historical?.head_sha ?? revision.sha) ||
      (historical && run.run_attempt !== historical.run_attempt)
    ) {
      throw new Error(
        "NuGet run or revision changed. Inspect before resuming.",
      );
    }
    queued =
      run.status === "queued" &&
      previous?.status === "queued" &&
      previous.run_attempt === run.run_attempt &&
      previous.updated_at === run.updated_at
        ? queued + 1
        : 0;
    if (run.status === "completed") {
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `NuGet current-main pipeline remains pending: ${run.html_url}`,
      );
    }
    await new Promise((resolve) =>
      setTimeout(
        resolve,
        Math.min(
          deadline - Date.now(),
          (session.options.pollIntervalMs ?? 5000) * 2 ** Math.min(queued, 4),
        ),
      ),
    );
  }
  const jobs = await github.runs.jobs(slug, id, { attempt: run.run_attempt });
  if (run.conclusion === "failure") {
    await inspectFailure(run, jobs);
  }
  const pkg = session.plan.package;
  const required = requiredJobs(pkg);
  if (
    session.options.repository &&
    pkg.workflow_jobs?.length &&
    /^[\w.-]+\.ya?ml$/.test(publisher.workflow)
  ) {
    const docs = new Map();
    for (const [index, key] of required.entries()) {
      const chain = pkg.workflow_callees?.[index - pkg.workflow_jobs.length];
      const workflow = chain?.split(" -> ").at(-2) ?? publisher.workflow;
      if (!/^[\w.-]+\.ya?ml$/.test(workflow)) {
        throw new Error("Invalid publishing workflow");
      }
      if (!docs.has(workflow)) {
        const file = path.join(
          session.options.repository,
          ".github/workflows",
          workflow,
        );
        docs.set(workflow, parse(await readFile(file, "utf8")));
      }
      const label = docs.get(workflow).jobs?.[key]?.name;
      if (typeof label === "string" && label.trim()) {
        required[index] = label;
      }
    }
  }
  if (
    run.head_sha !== (historical?.head_sha ?? revision.sha) ||
    (historical && run.run_attempt !== historical.run_attempt) ||
    run.status !== "completed" ||
    run.conclusion !== "success" ||
    !jobs.length ||
    unmetJobs(jobs, required).length
  ) {
    throw new Error(
      `NuGet current-main pipeline has incomplete gates: ${run.html_url}`,
    );
  }
  const publishing = pkg.workflow_callees?.length
    ? required.slice(pkg.workflow_jobs?.length ?? 0)
    : required;
  const methods = [];

  for (const job of jobs.filter(
    (job) =>
      job.conclusion === "success" &&
      (required.length
        ? publishing.some(
            (name) =>
              matchesJob({ name: job.name.split(" / ").at(-1) }, name) ||
              job.name === name,
          ) &&
          (!pkg.workflow_jobs?.length ||
            required
              .slice(0, pkg.workflow_jobs.length)
              .some((name) => matchesJob(job, name)))
        : relevantJob(job)),
  )) {
    const source = await cachedRead(cache, `log:${slug}:${job.id}`, () =>
      github.runs.jobLog(slug, job.id),
    );
    if (
      typeof source === "string" &&
      /already exists|conflict|skipping duplicate|login failed/i.test(source)
    ) {
      throw new Error(
        "NuGet method and upload unverified due to conflicting job evidence",
      );
    }
    methods.push(...uploadMethods(source, pkg, job));
  }
  if (
    !methods.length ||
    new Set(methods.map((m) => m.selected_method)).size !== 1
  ) {
    throw new Error(
      "NuGet authentication method and actual upload are unverified; require a publishing job with an accepted package/version record or NuGet/login and a unique successful NuGet.org push (duplicate skips are not uploads)",
    );
  }
  const fresh = await github.rest.request(
    `/repos/${slug}/commits/${encodeURIComponent(repo.default_branch)}`,
  );
  if (fresh.sha !== revision.sha) {
    throw new Error(
      "main advanced during NuGet verification; follow its new run before claiming completion",
    );
  }
  const versions = [...new Set(methods.map((method) => method.version))];
  if (versions.length !== 1) {
    throw new Error("NuGet actual released version is ambiguous");
  }
  const released = { ...session.plan.package, version: versions[0] };
  if (session.options.verifyNugetPublic) {
    await session.options.verifyNugetPublic(released);
  } else {
    const checked = await session.capture({
      command: {
        program: "python3",
        args: [
          fileURLToPath(new URL("./nuget-publish.py", import.meta.url)),
          /\.nuspec$/i.test(pkg.manifest)
            ? "--verify-native"
            : "--verify-public",
          session.plan.package.name,
          released.version,
        ],
      },
      cwd: ".",
    });
    if (checked.code !== 0) {
      throw new Error(
        "exact NuGet public download and consumer restore/build remain unverified",
      );
    }
  }
  if (historical) {
    const latest = await github.runs.get(slug, id);
    if (
      latest.head_sha !== historical.head_sha ||
      latest.run_attempt !== historical.run_attempt ||
      latest.conclusion !== "success"
    ) {
      throw new Error("NuGet release attempt changed");
    }
  }
  await session.refreshActivation?.();
  session.outcome = {
    status: "verified",
    url: run.html_url,
    ci: {
      run_id: id,
      attempt: run.run_attempt,
      sha: run.head_sha,
      head_sha: revision.sha,
      fresh_head: !historical,
      release_commits: chain ?? [],
      jobs,
      authentication: methods,
    },
    public_version: released.version,
    consumer: /\.nuspec$/i.test(pkg.manifest)
      ? "native-archive-verified"
      : "passed",
  };
  console.log(JSON.stringify(session.outcome));
}

function matchesJob(job, name) {
  const expected = name.toLowerCase();
  const parts = expected.split(/\$\{\{\s*matrix\.[\w.-]+\s*\}\}/);
  return (
    job.name.toLowerCase() === expected ||
    job.name
      .toLowerCase()
      .split(" / ")
      .some((segment) => {
        if (
          segment.trim() === expected ||
          segment.trim().replace(/ \(.*\)$/, "") === expected
        ) {
          return true;
        }
        if (
          parts.length < 2 ||
          !parts.some((part) => part.trim()) ||
          !segment.startsWith(parts[0])
        ) {
          return false;
        }
        let offset = parts[0].length;
        for (const part of parts.slice(1, -1)) {
          const pos = segment.indexOf(part, offset + 1);
          if (pos < 0) {
            return false;
          }
          offset = pos + part.length;
        }
        return (
          segment.endsWith(parts.at(-1)) &&
          segment.length > offset + parts.at(-1).length
        );
      })
  );
}
