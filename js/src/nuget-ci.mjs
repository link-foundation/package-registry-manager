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
  const pattern = auth
    ? /publish|push|authenticate|api key authentication|nuget\/login/i
    : /(?:^| \/ )publish(?:$| \()|publish.*nuget|nuget.*publish|publish package|push(?:to)?nuget|push package|nuget push/i;
  return [job, ...(job.steps ?? [])].some((step) => pattern.test(step.name));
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
  const failed = runs.find((run) => run.conclusion === "failure");
  const changes =
    session.options.recoveryChanges?.get(`${slug}:${publisher.workflow}`) ?? [];
  let result;
  if (
    !session.values?.run_id &&
    failed &&
    changes.length &&
    current?.conclusion !== "success"
  ) {
    const jobs = await github.runs.jobs(slug, failed.id);
    const causal = [];
    const auth = new RegExp(AUTH_FAILURE_PATTERNS.nuget.join("|"), "i");
    for (const job of jobs.filter(
      (job) => job.conclusion === "failure" && relevantJob(job, true),
    )) {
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
  const id = Number(session.values?.run_id) || (result?.runId ?? current?.id);
  if (!id) {
    throw new Error(
      "NuGet current-main release has not executed; PR checks and settings readback do not verify publication",
    );
  }
  const deadline = Date.now() + (session.options.waitTimeoutMs ?? 600000);
  let run;
  for (;;) {
    run = await github.runs.get(slug, id);
    if (run.status === "completed") {
      break;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `NuGet current-main pipeline remains pending: ${run.html_url}`,
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, session.options.pollIntervalMs ?? 5000),
    );
  }
  const jobs = await github.runs.jobs(slug, id);
  const pkg = session.plan.package;
  let required = requiredJobs(pkg);
  if (
    session.options.repository &&
    pkg.workflow_jobs?.length &&
    /^[\w.-]+\.ya?ml$/.test(publisher.workflow)
  ) {
    const file = path.join(
      session.options.repository,
      ".github/workflows",
      publisher.workflow,
    );
    const doc = parse(await readFile(file, "utf8"));
    required = requiredJobs({
      ...pkg,
      workflow_job_names: pkg.workflow_jobs.map((key) => doc.jobs?.[key]?.name),
    });
  }
  if (
    run.head_sha !== revision.sha ||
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
  const expected = pkg.expected_version ?? pkg.version;
  for (const job of jobs.filter(
    (job) =>
      job.conclusion === "success" &&
      (required.length
        ? publishing.some((name) => matchesJob(job, name))
        : relevantJob(job)),
  )) {
    const source = await github.runs.jobLog(slug, job.id);
    if (typeof source !== "string") {
      continue;
    }
    if (
      expected &&
      /Run NuGet\/login@/i.test(source) &&
      /dotnet nuget push/i.test(source) &&
      !/already exists|Conflict|skipping duplicate|login failed/i.test(source)
    ) {
      const filename = `${pkg.name}.${expected}.nupkg`;
      if (
        source
          .split("\n")
          .some((line) =>
            ["api.nuget.org/", "www.nuget.org/"].some((host) =>
              line
                .toLowerCase()
                .includes(
                  `pushing ${filename.toLowerCase()} to 'https://${host}`,
                ),
            ),
          ) &&
        /Your package was pushed\./i.test(source) &&
        (source.match(/Pushing .*?\.nupkg/gi) ?? []).length === 1
      ) {
        methods.push({
          job: job.name,
          package_id: pkg.name,
          version: expected,
          publication: "accepted",
          selected_method: "trusted-publishing",
        });
      }
    }
    for (const line of source.split("\n")) {
      const start = line.indexOf("{");
      if (start < 0) {
        continue;
      }
      try {
        const evidence = JSON.parse(line.slice(start));
        if (
          ["trusted-publishing", "token-fallback"].includes(
            evidence.selected_method,
          ) &&
          evidence.publication === "accepted" &&
          (!expected || expected === evidence.version) &&
          evidence.package_id?.toLowerCase() ===
            session.plan.package.name.toLowerCase() &&
          /^[0-9][0-9a-z.+-]*$/i.test(evidence.version ?? "")
        ) {
          methods.push({
            job: job.name,
            selected_method: evidence.selected_method,
            publication: "accepted",
            package_id: pkg.name,
            version: evidence.version,
          });
        }
      } catch {
        /* Invalid or unavailable logs cannot establish a method. */
      }
    }
  }
  if (!methods.length) {
    throw new Error(
      "NuGet authentication method and actual upload are unverified; require a publishing job with an accepted package/version record or NuGet/login and a unique successful NuGet.org push (duplicate skips are not uploads)",
    );
  }
  const fresh = await github.rest.request(
    `/repos/${slug}/commits/${encodeURIComponent(repo.default_branch)}`,
  );
  if (fresh.sha !== run.head_sha) {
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
  await session.refreshActivation?.();
  session.outcome = {
    status: "verified",
    url: run.html_url,
    ci: {
      run_id: id,
      attempt: run.run_attempt,
      sha: run.head_sha,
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

const matchesJob = (job, name) =>
  job.name
    .split(" / ")
    .map((segment) =>
      segment
        .trim()
        .toLowerCase()
        .replace(/ \(.*\)$/, ""),
    )
    .join(" / ")
    .split(" / ")
    .some((segment) => segment === name.toLowerCase()) ||
  job.name.toLowerCase() === name.toLowerCase();
