import { correlatePreflight, npmPreflight } from "./npm-preflight.mjs";
import { nugetStages } from "./nuget-evidence.mjs";
import { githubPages } from "./github-pages.mjs";
import { repositorySlug } from "./repository-identity.mjs";

export const RELEASE_RUN_FIELDS =
  "databaseId,attempt,conclusion,status,url,headSha,headBranch,event,createdAt";
/** Registry rejection of the workflow's trusted-publishing identity. */
export const PUBLISH_REJECTED =
  /(npm|crates\.io|PyPI|NuGet|RubyGems|JSR|GHCR|Docker Hub|Maven Central|Packagist|Go Modules|VSCode Marketplace) (?:rejected|refused) the OIDC (?:package |token )?exchange(?: for ([^\s()]+))?[ \t]*\((?:400|401|403|404)\)|trusted publisher[^\n]*(?:does not match|mismatch)|(?:invalid|unregistered)[-_ ](?:publishing[-_ ])?publisher/i;

export function rejectedFor(output, { registry, package: item }) {
  const key = (s) => s.toLowerCase().replace(/[. -]/g, "");
  return output.split(/\r?\n/).some((line) => {
    const match = PUBLISH_REJECTED.exec(line);
    if (!match) {
      return false;
    }
    const [, source, name] = match;
    if (!source && /OIDC .*exchange/i.test(line)) {
      return false;
    }
    return (
      (!source || key(source) === key(registry)) &&
      (!name || name === item.name)
    );
  });
}
const PUBLISH_JOB =
  /(?:^|[^a-z])(?:publish(?:ing)?|preflight|check API key authentication|prepare-release \/ authenticate)(?:[^a-z]|$)/i;

/** Only failed publish/preflight jobs (or failed publishing steps) qualify. */
export function failedPublishingJob(jobs) {
  return jobs.some(
    (job) =>
      job.conclusion === "failure" &&
      (npmPreflight(job) ||
        PUBLISH_JOB.test(job.name ?? "") ||
        job.steps?.some(
          (step) =>
            step.conclusion === "failure" && PUBLISH_JOB.test(step.name ?? ""),
        )),
  );
}

/** Keep PRs, tags and other branches out even if a tool ignores its filters. */
export function eligibleReleaseRuns(runs, branch) {
  const unique = new Map();
  for (const run of runs) {
    if (
      run.headBranch === branch &&
      ["push", "workflow_dispatch"].includes(run.event)
    ) {
      unique.set(run.databaseId, run);
    }
  }
  return [...unique.values()].sort(
    (left, right) =>
      String(right.createdAt).localeCompare(String(left.createdAt)) ||
      Number(right.databaseId) - Number(left.databaseId),
  );
}

export async function releaseHistory(session, slug, branch) {
  const capture = (args) =>
    session.capture({ command: { program: "gh", args }, cwd: "." });
  const rest = await session.options?.releaseGateway?.();
  const runs = [];
  // Each event gets its own bounded history, so PR traffic cannot hide releases.
  for (const event of ["push", "workflow_dispatch"]) {
    if (rest) {
      const path = `/repos/${slug}/actions/workflows/${encodeURIComponent(session.plan.trusted_publisher.workflow)}/runs`;
      const { workflow_runs } = await rest.request(
        `${path}?event=${event}&branch=${encodeURIComponent(branch)}&per_page=4`,
      );
      runs.push(
        ...workflow_runs.map((r) => ({
          ...r,
          databaseId: r.id,
          headBranch: r.head_branch,
          headSha: r.head_sha,
          url: r.html_url,
          createdAt: r.created_at,
        })),
      );
      continue;
    }
    const list = await capture([
      "run",
      "list",
      "--repo",
      slug,
      "--workflow",
      session.plan.trusted_publisher.workflow,
      "--branch",
      branch,
      "--event",
      event,
      "--limit",
      "100",
      "--json",
      RELEASE_RUN_FIELDS,
    ]);
    if (list.code !== 0) {
      throw new Error("could not list the release workflow runs");
    }
    runs.push(...JSON.parse(String(list.stdout || "[]")));
  }
  return eligibleReleaseRuns(runs, branch);
}

/** Cache one selection so inspection and repair retry the same release. */
export async function selectReleaseRun(session) {
  if (session.releaseSelection) {
    return session.releaseSelection;
  }
  const slug = repositorySlug(session.plan.repository);
  const capture = (args) =>
    session.capture({ command: { program: "gh", args }, cwd: "." });
  const gateway = await session.options?.releaseGateway?.();
  const result = gateway
    ? {
        code: 0,
        stdout: (await gateway.request(`/repos/${slug}`)).default_branch,
      }
    : await capture(["api", `repos/${slug}`, "--jq", ".default_branch"]);
  const branch = String(result.stdout ?? "").trim();
  if (
    result.code !== 0 ||
    !branch ||
    branch.startsWith("-") ||
    /[\s:]/.test(branch)
  ) {
    throw new Error(
      "could not determine the release workflow's default branch",
    );
  }
  const eligible = await releaseHistory(session, slug, branch);
  for (const run of eligible.slice(0, 4)) {
    if (!["success", "failure"].includes(run.conclusion)) {
      break;
    }
    if (
      run.conclusion === "success" &&
      !eligible.some((r) => r.conclusion === "failure")
    ) {
      break;
    }
    const rest = await session.options?.releaseGateway?.();
    const detailsDoc = rest && {
      jobs: await githubPages(
        (path) => rest.request(path),
        `/repos/${slug}/actions/runs/${run.databaseId}/jobs`,
      ),
    };
    const jobs =
      detailsDoc?.jobs?.map((j) => ({ ...j, databaseId: j.id })) ??
      (await loadJobs(run));
    if (
      !jobs.length ||
      detailsDoc?.total_count > jobs.length ||
      jobs.some(published)
    ) {
      break;
    }
    if (run.conclusion === "failure" && failedPublishingJob(jobs)) {
      session.releaseSelection = { run, publishFailure: true, branch, jobs };
      return session.releaseSelection;
    }
  }
  async function loadJobs(run) {
    const details = await capture([
      "run",
      "view",
      String(run.databaseId),
      "--repo",
      slug,
      "--json",
      "jobs",
    ]);
    if (details.code !== 0) {
      throw new Error("could not read the failed release jobs");
    }
    return JSON.parse(String(details.stdout || "{}")).jobs ?? [];
  }
  session.releaseSelection = {
    run: eligible[0],
    publishFailure: false,
    branch,
  };
  return session.releaseSelection;
}

export function published(job) {
  const completed = (entry) =>
    entry.conclusion === "success" &&
    /\b(?:publish(?:ing)?|release)\b/i.test(entry.name ?? "") &&
    !/preflight|check|preview|dry.run/i.test(entry.name);
  const uploads = job.steps?.filter(
    (s) =>
      /\b(?:publish(?:ing)?|deploy|upload|push)\b/i.test(s.name) &&
      !/preflight|check|preview|dry.run|artifact|setup|install|cache|smoke/i.test(
        s.name,
      ),
  );
  if (uploads?.length) {
    return uploads.some((s) => s.conclusion === "success");
  }
  return job.steps?.length ? job.steps.some(completed) : completed(job);
}

export async function guardRetry(session) {
  const selected = session.releaseSelection;
  session.releaseSelection = undefined;
  const fresh = await selectReleaseRun(session);
  const slug = repositorySlug(session.plan.repository);
  const gateway = await session.options?.releaseGateway?.();
  const head = gateway
    ? {
        code: 0,
        stdout:
          (
            await gateway.request(
              `/repos/${slug}/commits/${encodeURIComponent(fresh.branch)}`,
            )
          ).sha ?? "",
      }
    : await session.capture({
        command: {
          program: "gh",
          args: [
            "api",
            `repos/${slug}/commits/${encodeURIComponent(fresh.branch)}`,
            "--jq",
            ".sha",
          ],
        },
        cwd: ".",
      });
  if (
    !fresh.publishFailure ||
    selected.branch !== fresh.branch ||
    fresh.run.databaseId !== selected.run.databaseId ||
    !selected.run.headSha ||
    fresh.run.headSha !== selected.run.headSha ||
    head.code !== 0 ||
    head.stdout.trim() !== selected.run.headSha
  ) {
    throw new Error(
      "Release superseded or default branch changed. Use setup --recover-release VERSION to verify a current release.",
    );
  }
}

export async function failureLog(session, step) {
  const jobs = session.releaseSelection?.jobs
    ?.filter((j) => j.databaseId && failedPublishingJob([j]))
    .slice(0, 4);
  if (!jobs?.length) {
    return session.capture(step);
  }
  const logs = [];
  const preflight = jobs.find(npmPreflight);
  if (preflight) {
    session.conditions.delete("release-dispatch");
    session.conditions.delete("verify-release");
  }
  const rest = await session.options?.releaseGateway?.();
  for (const job of jobs) {
    if (rest) {
      const slug = repositorySlug(session.plan.repository);
      const log = await rest.text(
        `/repos/${slug}/actions/jobs/${job.databaseId}/logs`,
      );
      if (typeof log !== "string") {
        return { code: 1, stdout: "" };
      }
      logs.push(log);
      continue;
    }
    const result = await session.capture({
      ...step,
      command: {
        program: "gh",
        args: [...step.command.args, "--job", String(job.databaseId)],
      },
    });
    if (result.code !== 0) {
      return result;
    }
    logs.push(result.stdout);
  }
  if (preflight) {
    const log = logs[jobs.indexOf(preflight)];
    const reason = await correlatePreflight(session, log);
    if (reason) {
      console.log(`  npm preflight retry skipped because ${reason}.`);
      return { code: 0, stdout: "", skipped: true };
    }
    session.preflightId = preflight.databaseId;
    return { code: 0, stdout: log };
  }
  return { code: 0, stdout: logs.join("\n") };
}

export function nugetAuthenticationBlocked(item, jobs) {
  const evidence = nugetStages(jobs);
  return (
    item.registry === "nuget" &&
    evidence.package_verify !== "failure" &&
    (evidence.exchange === "failure" || evidence.authentication === "failure")
  );
}

export async function nugetUserState(item, repo, options) {
  const gate = item.authentication_gate;
  if (gate?.variable === "NUGET_USER" && gate.state) {
    return gate.state === "enabled"
      ? "configured"
      : ["absent", "disabled"].includes(gate.state)
        ? "missing"
        : "unknown";
  }
  if (!repo) {
    return "unknown";
  }
  try {
    const github =
      options.github ?? (await import("./github.mjs")).githubServices(options);
    const variable = await github
      .variables({
        repo,
        ...(item.environment ? { environment: item.environment } : {}),
      })
      .effective("NUGET_USER");
    return variable.verified
      ? variable.value
        ? "configured"
        : "missing"
      : "unknown";
  } catch {
    return "unknown";
  }
}
