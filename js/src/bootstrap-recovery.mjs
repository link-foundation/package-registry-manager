import { firstFailure, npmPreflight } from "./npm-preflight.mjs";
import {
  failedPublishingJob,
  guardRetry,
  releaseHistory,
} from "./release-runs.mjs";
import { trustNpmSpec } from "./prerequisites.mjs";
import { probePackage } from "./registry-state.mjs";
import {
  publisherIdentities,
  publisherMatches,
  repositorySlug,
} from "./repository-identity.mjs";

const FIRST_PUBLICATION =
  /npm trusted publisher verification failed for ((?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*) \(HTTP 404\)\. The package is unavailable publicly\. A maintainer must publish the first\b/g;
export function firstPublicationFailure(log, name) {
  return Array.from(log.matchAll(FIRST_PUBLICATION)).some(
    ([, pkg]) => pkg === name,
  );
}

/** Bootstrap is a repaired prerequisite, separate from OIDC rejection. */
export function bootstrapNames(log, plan) {
  const names = [];
  for (const [, name] of log.matchAll(FIRST_PUBLICATION)) {
    if (
      !plan ||
      (plan.registry === "npm" &&
        plan.package.name === name &&
        plan.trusted_publisher?.workflow)
    ) {
      names.push(name);
    }
  }
  for (const [, name, workflow] of log.matchAll(
    /Publish ((?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*) manually once, then configure npm trusted publishing for ([\w.-]+\.ya?ml)\b/g,
  )) {
    if (
      !plan ||
      (plan.registry === "npm" &&
        plan.package.name === name &&
        plan.trusted_publisher?.workflow === workflow)
    ) {
      names.push(name);
    }
  }
  for (const match of log.matchAll(
    /npm owner setup required for ([^:\n]+):|npm has no package (\S+) yet\b/gi,
  )) {
    for (const name of (match[1] ?? match[2]).split(/[,\s]+/).filter(Boolean)) {
      if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name)) {
        return [];
      }
      names.push(name);
    }
  }
  return [...new Set(names)];
}

/** Fresh name and exact publisher checks are equivalent to the owner-setup preflight. */
export async function verifyBootstrapRecovery(session) {
  if (!session.bootstrapNames?.length) {
    return;
  }
  for (const name of session.bootstrapNames) {
    const state = await (session.options.probePackage ?? probePackage)(
      { ...session.plan.package, name },
      {
        ...session.options,
        probeReads: undefined,
        requireIntegrity: session.firstPublication,
      },
    );
    if (state.exists !== true) {
      throw new Error(`bootstrap preflight still unresolved for ${name}`);
    }
    if (
      session.firstPublication &&
      (!session.plan.package.version ||
        state.version !== session.plan.package.version ||
        !state.integrity_valid ||
        state.tarball_verified !== true ||
        state.trusted !== false)
    ) {
      throw new Error(
        "Retry requires the exact bootstrap version and a public archive matching its integrity metadata.",
      );
    }
    if (
      session.preflightId ||
      (session.firstPublication && name === session.plan.package.name)
    ) {
      if (
        !session.publisherStored ||
        !session.plan.package.configured_publishers?.some((entry) =>
          publisherMatches(
            entry,
            session.plan.trusted_publisher,
            session.plan.package,
          ),
        )
      ) {
        throw new Error(
          "Retry skipped because the new npm publisher was not verified.",
        );
      }
      if (
        state.trusted !== false ||
        state.version !== session.plan.package.version
      ) {
        throw new Error(
          "Retry skipped because a release may already be published or the bootstrap version changed.",
        );
      }
      continue;
    }
    const trust = session.plan.steps?.find(
      (step) => step.id === "verify-trusted-publisher",
    )?.command;
    const args = trust
      ? trust.args.map((argument) =>
          argument === session.plan.package.name ? name : argument,
        )
      : [
          "-y",
          trustNpmSpec(process.versions.node),
          "trust",
          "list",
          name,
          "--browser=false",
        ];
    const result = await session.capture({
      command: { program: trust?.program ?? "npx", args },
    });
    if (
      result.code !== 0 ||
      !publisherIdentities(String(result.stdout)).some((publisher) =>
        publisherMatches(publisher, session.plan.trusted_publisher),
      )
    ) {
      throw new Error(`bootstrap publisher is not verified for ${name}`);
    }
  }
  if (session.preflightId) {
    await guardRetry(session);
    const { run, jobs } = session.releaseSelection;
    if (
      !firstFailure(run) ||
      !jobs.some(
        (job) => job.databaseId === session.preflightId && npmPreflight(job),
      ) ||
      !jobs.some(
        (job) => job.conclusion === "skipped" && /\bpublish\b/i.test(job.name),
      )
    ) {
      throw new Error(
        "Retry skipped because the preflight has already been retried or publication changed.",
      );
    }
    return;
  }
  if (session.firstPublication) {
    await guardRetry(session);
    if (!firstFailure(session.releaseSelection.run)) {
      throw new Error("Bootstrap run changed or was retried");
    }
    return;
  }
  const slug = repositorySlug(session.plan.repository);
  const result = await session.capture({
    command: {
      program: "gh",
      args: [
        "api",
        `repos/${slug}/commits/${session.releaseSelection.branch}`,
        "--jq",
        ".sha",
      ],
    },
    cwd: ".",
  });
  if (
    result.code !== 0 ||
    String(result.stdout).trim() !== session.releaseSelection.run.headSha
  ) {
    throw new Error(
      "default branch changed; follow the new revision's release instead of rerunning the old SHA",
    );
  }
}

/** Retry only jobs whose own failed log contains the repaired prerequisite. */
export async function recoverBootstrap(session) {
  await verifyBootstrapRecovery(session);
  const selection = session.releaseSelection;
  const slug = repositorySlug(session.plan.repository);
  const jobIds = session.preflightId ? [session.preflightId] : [];
  for (const job of session.preflightId ? [] : (selection.jobs ?? [])) {
    if (
      job.conclusion !== "failure" ||
      (session.firstPublication &&
        (!Number.isSafeInteger(job.databaseId) || !failedPublishingJob([job])))
    ) {
      continue;
    }
    const log = await session.capture({
      command: {
        program: "gh",
        args: [
          "run",
          "view",
          String(selection.run.databaseId),
          "--repo",
          slug,
          "--job",
          String(job.databaseId),
          "--log",
        ],
      },
      cwd: ".",
    });
    if (log.code !== 0) {
      throw new Error(
        "causal failed-job logs are unavailable; no CI was restarted",
      );
    }
    if (
      session.firstPublication
        ? firstPublicationFailure(String(log.stdout), session.plan.package.name)
        : bootstrapNames(String(log.stdout), session.plan).some((name) =>
            session.bootstrapNames.includes(name),
          )
    ) {
      jobIds.push(job.databaseId);
    }
  }
  if (!jobIds.length) {
    throw new Error(
      "no causal bootstrap job could be verified; unrelated failed jobs were not retried",
    );
  }
  const changes =
    session.options.recoveryChanges?.get(
      `${slug}:${session.plan.trusted_publisher.workflow}`,
    ) ?? [];
  if (
    !changes.length ||
    ((session.preflightId || session.firstPublication) &&
      !changes.includes(session.plan.package.name))
  ) {
    throw new Error(
      "no verified configuration change in this setup; CI was not restarted",
    );
  }
  const { githubServices } = await import("./github.mjs");
  const github = session.options.github ?? githubServices(session.options);
  const [latest] = await releaseHistory(session, slug, selection.branch);
  if (
    !latest ||
    latest.databaseId !== selection.run.databaseId ||
    latest.conclusion !== "failure" ||
    ((session.preflightId || session.firstPublication) &&
      (!firstFailure(latest) || latest.headSha !== selection.run.headSha))
  ) {
    throw new Error(
      "The failed bootstrap run was superseded or changed. No jobs were restarted.",
    );
  }
  const result = await github.repair.verify({
    repo: slug,
    workflow: session.plan.trusted_publisher.workflow,
    runId: selection.run.databaseId,
    jobIds,
    changes: changes.map(() => ({
      kind: "setting",
      changed: true,
      verified: true,
    })),
    timeout: session.options.waitTimeoutMs ?? 600000,
  });
  console.log(JSON.stringify({ bootstrap_recovery: result }));
  session.conditions.delete("release-dispatch");
  session.values.run_id = String(result.runId);
  if (result.status !== "success") {
    throw new Error(
      `repaired bootstrap CI remains ${result.status}; ${result.runUrl ?? selection.run.url}`,
    );
  }
  const { verifyNpmRelease } = await import("./npm-release.mjs");
  const packages = await verifyNpmRelease(session, result.runId);
  session.outcome = {
    status: "verified",
    url: result.runUrl,
    ci: result,
    packages,
  };
}
