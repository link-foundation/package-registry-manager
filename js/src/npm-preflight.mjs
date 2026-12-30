import { repositorySlug } from "./repository-identity.mjs";

export function npmPreflight(job) {
  return (
    job.conclusion === "failure" &&
    job.name === "Verify npm trusted publisher" &&
    job.steps?.some(
      (step) =>
        step.conclusion === "failure" &&
        step.name === "Run node scripts/setup-npm.mjs",
    )
  );
}

export function firstFailure(run) {
  return (
    run?.event === "push" &&
    run.status === "completed" &&
    run.conclusion === "failure" &&
    (run.attempt ?? run.run_attempt) === 1 &&
    /^[a-f0-9]{40}$/.test(run.headSha)
  );
}

// Both the GitHub JWT request and npm exchange can throw exactly this error.
// Bind the stack to the POST call in the failed commit, never the local checkout.
export async function correlatePreflight(session, log) {
  const {
    plan,
    releaseSelection: { run, jobs },
  } = session;
  const slug = repositorySlug(plan.repository);
  const workflow = plan.trusted_publisher?.workflow;
  if (!firstFailure(run)) {
    return "the failed push is no longer a completed first attempt";
  }
  if (
    !jobs.some((j) => j.conclusion === "skipped" && /\bpublish\b/i.test(j.name))
  ) {
    return "no skipped publish job";
  }
  if (!session.publisherWasMissing) {
    return "no evidence that the publisher was missing";
  }
  const diagnostic = `Verify npm access for ${slug}, Trusted Publisher workflow ${workflow} and Allowed actions > npm publish`;
  const start = log.indexOf(diagnostic);
  const block = log.slice(start, start + 2048);
  const trace =
    /\[cause\]: HttpError: HTTP 404 Not Found[^\n]*\n[^\n]*at token \([^\n]*\/scripts\/npm-identity\.mjs:\d+:\d+\)[\s\S]*?at async file:[^\n]*\/scripts\/npm-identity\.mjs:(\d+):\d+[\s\S]*?at async verifyIdentity [^\n]*[\s\S]*?at async file:[^\n]*\/scripts\/setup-npm\.mjs:(\d+):\d+/.exec(
      block,
    );
  if (
    plan.registry !== "npm" ||
    !slug ||
    !/^[\w.-]+\.ya?ml$/.test(workflow) ||
    start < 0 ||
    !trace
  ) {
    return "unconfirmed npm exchange, repository or workflow";
  }
  const read = async (path) => {
    const result = await session.capture({
      command: {
        program: "gh",
        args: [
          "api",
          `repos/${slug}/contents/${path}?ref=${run.headSha}`,
          "-H",
          "Accept: application/vnd.github.raw+json",
        ],
      },
      cwd: ".",
    });
    if (result.code !== 0) {
      throw new Error("source unavailable");
    }
    return String(result.stdout);
  };
  try {
    const manifest = JSON.parse(await read("package.json"));
    if (
      manifest.name !== plan.package.name ||
      !manifest.version ||
      manifest.version !== plan.package.version
    ) {
      return "the pinned package name or version differs";
    }
    const setup = await read("scripts/setup-npm.mjs");
    const identity = await read("scripts/npm-identity.mjs");
    const call = identity
      .split("\n")
      .slice(Number(trace[1]) - 1, Number(trace[1]) + 5)
      .join("")
      .replaceAll(/\s/g, "");
    if (
      setup.split("\n")[Number(trace[2]) - 1]?.trim() !==
        "await verifyIdentity(manifest.name);" ||
      !/^awaittoken\(['"]POST['"],`https:\/\/registry\.npmjs\.org\/-\/npm\/v1\/oidc\/token\/exchange\/package\/\$\{encodeURIComponent\(name\)\}`/.test(
        call,
      )
    ) {
      return "the stack does not identify the npm package exchange";
    }
    const workflowSource = await read(`.github/workflows/${workflow}`);
    if (
      !/run: node scripts\/version-and-commit\.mjs[^\n]*[\s\S]*?run: node scripts\/publish-to-npm\.mjs/.test(
        workflowSource,
      )
    ) {
      return "cannot distinguish the bootstrap version from a subsequent release";
    }
  } catch {
    return "the failed revision could not be verified";
  }
  return undefined;
}
