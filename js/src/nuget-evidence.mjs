const login =
  /NuGet\/login|trusted publishing|NuGet token exchange|log in to nuget/i;
const verify = /push scope|verifykey|packageverify|check-nuget/i;
export const remediation =
  "PackageVerify blocked the release. Push permission and the provider reason are unknown. Do not repeat the probe, rotate, widen or derive a key. Review prepare-release.yml and restrict scripts/check-nuget.sh to the static-key path. After OIDC login, skip verifykey against old versions. Keep fail-closed NuGet/login, exact publisher and package checks, validated artifact push, public version download and consumer tests. Update experiments/release-automation/test_workflow.py and changelog.d/README.md together. After review, check the new head for queued runs and the exact saved version. Only if both are absent, resume setup --execute --registry nuget --package ID --recover-release VERSION.";

export function nugetStages(jobs, logs = "") {
  const evidence = {
    exchange: "unknown",
    package_verify: "unknown",
    push: "unknown",
  };
  for (const job of jobs) {
    const steps = [
      ...(job.steps ?? []),
      ...(job.failed_steps ?? []).map((name) => ({
        name,
        conclusion: "failure",
      })),
    ];
    for (const step of steps) {
      if (!["success", "failure"].includes(step.conclusion)) {
        continue;
      }
      if (verify.test(step.name)) {
        evidence.package_verify = step.conclusion;
      } else if (login.test(step.name)) {
        evidence.exchange = step.conclusion;
      } else if (
        /check API key authentication/i.test(step.name) &&
        step.conclusion === "failure"
      ) {
        evidence.authentication = "failure";
      }
    }
  }
  if (/Token exchange failed \(HTTP (?:401|403)\)/i.test(logs)) {
    evidence.exchange = "failure";
    const actual =
      /Workflow mismatch for policy [^\n]*?actual ['"]([\w.-]+\.ya?ml)['"]/i.exec(
        logs,
      )?.[1];
    if (actual) {
      evidence.actual_workflow = actual;
    }
  }
  return evidence;
}

export async function diagnoseAttempt(github, slug, run, jobs) {
  async function stages(rows) {
    const logs = [];
    for (const job of rows
      .filter(
        (j) =>
          j.conclusion === "failure" && nugetStages([j]).exchange === "failure",
      )
      .slice(0, 4)) {
      const log = await github.runs.jobLog(slug, job.id).catch(() => null);
      if (typeof log === "string") {
        logs.push(log);
      }
    }
    return nugetStages(rows, logs.join("\n"));
  }
  const current = await stages(jobs);
  const result = {
    run_id: run.id,
    attempt: run.run_attempt,
    sha: run.head_sha,
    current,
  };
  if (run.run_attempt > 1) {
    const previous = await github.runs
      .jobs(slug, run.id, { attempt: run.run_attempt - 1 })
      .catch(() => null);
    result.previous = previous ? await stages(previous) : "unavailable";
  }
  return result;
}
