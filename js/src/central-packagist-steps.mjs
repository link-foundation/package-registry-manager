import generateCentral from "./central-generate.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { waitForCompletion } from "./browser-completion.mjs";
import {
  ensurePackagistPackage,
  ensurePackagistHook,
  ensurePackagistUpdate,
} from "./packagist-setup.mjs";
import {
  verifyPackagistPublication,
  retryPackagistJobs,
} from "./packagist-publication.mjs";
import { ensureSigningKey } from "./central-signing.mjs";
import readCentralPair from "./central-token-page.mjs";
import { verifyNamespace } from "./central-namespace.mjs";
import { verifyCentralPublication } from "./central-publication.mjs";
import { githubServices } from "./github.mjs";
import { centralSelection } from "./central-recovery.mjs";
import { parse } from "yaml";
import { repositorySlug } from "./repository-identity.mjs";
import { verifySwiftConsumer, verifySwiftRelease } from "./swift-release.mjs";

/**
 * Generated Central, Packagist and SwiftPM steps and their handlers. None of
 * them is ever routed to the crates.io session.
 */
export const CENTRAL_PACKAGIST_STEPS = new Set([
  "ensure-central-credential-pair",
  "verify-namespace",
  "ensure-signing-key",
  "verify-central-publication",
  "ensure-packagist-package",
  "verify-packagist-package",
  "packagist-github-hook",
  "packagist-update-api",
  "verify-swift-release",
  "verify-swift-consumer",
  "verify-gradle-toolchain",
]);

/** Runs one generated Central/Packagist/SwiftPM step. */
export async function runCentralPackagistStep(session, step) {
  const handlers = {
    "ensure-central-credential-pair": ensureCentralPair,
    "verify-namespace": verifyNamespace,
    "ensure-signing-key": async (session, step) =>
      session.stepResults?.some(
        (s) => s.step === "ensure-central-credential-pair" && s.replacement,
      )
        ? {
            status: "not-used",
            reason: "Central pair recovery preserves signing material",
          }
        : ensureSigningKey(session, step),
    "verify-central-publication": verifyRecoveredPublication,
    "ensure-packagist-package": ensurePackagistPackage,
    "verify-packagist-package": async (session) => {
      const retry = await retryPackagistJobs(session);
      return { ...(await verifyPackagistPublication(session)), retry };
    },
    "packagist-github-hook": ensurePackagistHook,
    "packagist-update-api": ensurePackagistUpdate,
    "verify-swift-release": verifySwiftRelease,
    "verify-swift-consumer": verifySwiftConsumer,
    "verify-gradle-toolchain": manualPrerequisite,
  };
  const result = await handlers[step.id](session, step);
  record(session, step, result);
  return result;
}

/**
 * Collects the step result. Anything short of fresh evidence keeps the
 * setup incomplete; `stop` ends the plan before later browsers or commands.
 */
function record(session, step, result) {
  session.stepResults ??= [];
  session.stepResults.push({ step: step.id, ...result });
  if (
    !["verified", "present", "configured", "not-used"].includes(result.status)
  ) {
    session.incomplete ??= [];
    session.incomplete.push({ step: step.id, ...result });
  }
  if (result.stop) {
    session.outcome = {
      status: result.status,
      incomplete: session.incomplete ?? [],
    };
  }
  session.log(
    `${step.id}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
  );
}

function services(session) {
  return session.options.github ?? githubServices(session.options);
}

/** Selected secret presence at repository, then organization scope. */
async function secretPresence(session, names) {
  const slug = repositorySlug(session.plan.repository);
  const github = services(session);
  const owner = slug.split("/")[0];
  const present = [];
  const missing = [];
  for (const name of names) {
    let metadata = await github.secrets({ repo: slug }).getMetadata(name);
    if (!metadata) {
      try {
        metadata = await github.secrets({ org: owner }).getMetadata(name);
      } catch (error) {
        if (![403, 404, 422].includes(error.status)) {
          throw error;
        }
      }
    }
    (metadata ? present : missing).push(name);
  }
  return { slug, present, missing };
}

/**
 * Keeps an existing Central user-token pair; otherwise acquires one new
 * pair in the dedicated browser, holds both fields in memory and stores
 * them as encrypted GitHub secrets through gh-manager.
 */
async function ensureCentralPair(session, step) {
  const names = (step.secrets ?? []).map((entry) => entry.secret);
  if (names.length !== 2 || !session.plan.repository?.github_owner) {
    return {
      status: "unsupported",
      reason:
        "the Central pair needs GitHub repository coordinates and exactly two selected secret names",
      stop: true,
    };
  }
  const { slug, present, missing } = await secretPresence(session, names);
  const key = JSON.stringify([slug, ...names]);
  if (
    !missing.length &&
    (process.env.PRM_REPLACE_CENTRAL_PAIR !== slug ||
      session.options.centralPairs?.has(key))
  ) {
    const expiry = await centralExpiry(services(session), slug, names);
    return {
      status: expiry.expired ? "expired" : "present",
      ...(expiry.expired ? { stop: true } : {}),
      secrets: present,
      retry: session.options.centralPairs?.get(key),
      replacement: session.options.centralPairs?.has(key),
      reason: `Existing Central secrets kept. Presence does not prove validity. Authorize matched replacement with PRM_REPLACE_CENTRAL_PAIR=${slug}`,
      expiry,
    };
  }
  const { options } = session;
  if (
    options.noBrowser ||
    options.browserOptions?.attach ||
    options.browserOptions?.importScope === "full"
  ) {
    return {
      status: "manual-prerequisite",
      secrets: missing,
      reason: `generate a Central Portal user token at ${step.url} and store ${missing.join(" + ")} as encrypted secrets; automation needs a dedicated profile with domain-scoped sign-in import`,
      stop: true,
    };
  }
  if (
    present.length &&
    process.env.PRM_REPLACE_CENTRAL_PAIR === slug &&
    !session.stepResults?.some(
      (result) =>
        result.step === "verify-namespace" &&
        result.status === "verified" &&
        result.account,
    )
  ) {
    return {
      status: "unverified",
      reason:
        "Verify the signed-in Central account and namespace before replacing the pair",
      stop: true,
    };
  }
  const github = services(session);
  const ownership = session.stepResults?.find(
    (s) => s.step === "verify-namespace" && s.status === "verified",
  );
  const input = {
    slug,
    names,
    coordinate: session.plan.package.name,
    ownership,
    fetch: options.fetch,
    packages: (options.centralPlans ?? [session.plan])
      .filter((p) => repositorySlug(p.repository) === slug)
      .map((p) => p.package),
  };
  const selection =
    options.noRetry && missing.length
      ? { status: "not-run" }
      : await centralSelection(input, github, parse).catch(() => ({
          status: "unknown",
        }));
  if (!missing.length && selection.status !== "eligible") {
    return {
      status: "unverified",
      stop: true,
      reason:
        "No current failed publication proves this pair needs replacement. Check status --ci-health.",
      retry: selection,
    };
  }
  const replaces = present.length
    ? ` A Central token is a matched pair, so ${present.join(" + ")} is replaced too.`
    : "";
  if (
    !options.yes &&
    !/^y(?:es)?$/i.test(
      await session.prompt(
        `Generate one Central Portal user token and store ${names.join(" + ")} for ${slug}?${replaces} [y/N] `,
      ),
    )
  ) {
    return {
      status: "interrupted",
      secrets: missing,
      reason: "Central user-token creation declined",
      stop: true,
    };
  }
  const page = await session.automatedPage(
    {
      ...options.browserOptions,
      importScope: "domains",
    },
    true,
  );
  const rotate =
    process.env.PRM_REPLACE_CENTRAL_PAIR === slug && ownership?.account;
  const display = `prm-${slug.replace("/", "-")}-${selection.run_id ?? "setup"}`;
  if (
    !rotate ||
    (await page.evaluate("location.href").catch(() => null)) !== step.url
  ) {
    await page.goto(step.url);
  }
  let pair;
  if (rotate) {
    await page
      .evaluate(
        `(${generateCentral})(${JSON.stringify(display)},${JSON.stringify(ownership.account)})`,
      )
      .catch(() => false);
    for (let i = 0; i < 12; i++) {
      pair = await page.evaluate(READ_CENTRAL_PAIR).catch(() => null);
      if (pair?.token_name === display && pair.token_id && pair.expires_at) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (
      pair?.token_name !== display ||
      !pair.token_id ||
      !Number.isFinite(Date.parse(pair.expires_at)) ||
      Date.parse(pair.expires_at) > Date.now() + 190 * 86400000
    ) {
      return {
        status: "unverified",
        stop: true,
        reason:
          "Check the existing Central dialog and token list. Creation was not repeated.",
      };
    }
  } else {
    pair = await waitForCompletion(
      session,
      () => page.evaluate(READ_CENTRAL_PAIR),
      (p) => p?.username && p?.password,
      "Generate the Central user token and leave its dialog open. Never paste credentials.",
    );
  }
  if (!pair?.username || !pair?.password) {
    return {
      status: "manual-prerequisite",
      secrets: missing,
      reason:
        "the Central token dialog was not readable; nothing was stored, so the pair is still missing",
      stop: true,
    };
  }
  if (
    pair.revoked ||
    (pair.expires_at && Date.parse(pair.expires_at) <= Date.now())
  ) {
    return {
      status: "unverified",
      reason:
        "the displayed Central token is revoked or expired; nothing was stored",
      stop: true,
    };
  }
  // The user may have spent several minutes in the token dialog.
  if (!missing.length) {
    const current = await centralSelection(input, github, parse).catch(
      () => null,
    );
    if (JSON.stringify(current) !== JSON.stringify(selection)) {
      return {
        status: "unverified",
        stop: true,
        reason:
          "Central recovery evidence changed while waiting. No secrets were written.",
      };
    }
  }
  const values = [pair.username, pair.password];
  // The pair is matched: both fields are written together after the
  // explicit confirmation above, never one silently.
  for (const [index, name] of names.entries()) {
    const write = () =>
      github
        .secrets({ repo: slug })
        .set(name, values[index], { expiresAt: pair.expires_at ?? undefined });
    // Re-send only the interrupted field, using the same in-memory pair.
    await write()
      .catch(write)
      .catch(() => {
        throw new Error(
          `Central pair write incomplete (${index}/2 confirmed). Replace both fields with PRM_REPLACE_CENTRAL_PAIR=${slug} before retrying CI`,
        );
      });
  }
  const check = await Promise.all(
    names.map((name) => github.secrets({ repo: slug }).getMetadata(name)),
  );
  if (check.some((meta) => !meta)) {
    return {
      status: "unverified",
      secrets: names.filter((_, index) => !check[index]),
      reason: "gh-manager did not read the stored secrets back",
      stop: true,
    };
  }
  if (pair.token_id && github.variables) {
    await github.variables({ repo: slug }).ensure(
      "CENTRAL_TOKEN_IDENTITY",
      JSON.stringify({
        id: pair.token_id,
        name: pair.token_name,
        expires_at: pair.expires_at ?? null,
      }),
    );
  }
  const retry = options.noRetry
    ? { status: "not-run" }
    : await retryCausalJobs(session, input, selection);
  session.options.centralPairs?.set(key, retry);
  session.conditions.add("central-pair-stored");
  return {
    status: "configured",
    replacement: !missing.length,
    secrets: names,
    expiry: {
      status: pair.expires_at ? "server-reported" : "unknown",
      expires_at: pair.expires_at ?? null,
      token_name: pair.token_name ?? null,
    },
    retry,
  };
}

/**
 * Recheck the selected push and missing uploads before targeted repair.
 */
async function retryCausalJobs(session, input, previous) {
  if (previous.status !== "eligible") {
    return previous;
  }
  const github = services(session);
  const fresh = await centralSelection(
    { ...input, previous },
    github,
    parse,
  ).catch(() => ({ status: "unknown" }));
  if (!fresh.jobs?.length) {
    return fresh;
  }
  const result = await github.repair.verify({
    repo: input.slug,
    workflow: fresh.workflow,
    runId: fresh.run_id,
    jobIds: fresh.jobs,
    changes: [{ kind: "setting", changed: true, verified: true }],
    timeout: session.options.waitTimeoutMs ?? 600000,
  });
  return {
    status: result.status,
    run: result.runUrl,
    attempt_url: result.runAttempt
      ? `https://github.com/${input.slug}/actions/runs/${fresh.run_id}/attempts/${result.runAttempt}`
      : undefined,
    run_status: result.runStatus,
    jobs: fresh.jobs,
    head_sha: fresh.head_sha,
  };
}

async function verifyRecoveredPublication(session, step) {
  const result = await verifyCentralPublication(session, step);
  const retry = session.stepResults?.find(
    (s) => s.step === "ensure-central-credential-pair",
  )?.retry;
  if (!retry?.jobs?.length || result.status !== "verified") {
    return result;
  }
  const item = session.plan.package;
  const { group, artifact, version } = step.coordinates;
  if (!item.gradle?.multiplatform) {
    const jar = `https://repo1.maven.org/maven2/${group.replaceAll(".", "/")}/${artifact}/${version}/${artifact}-${version}.jar`;
    const res = await (session.options.fetch ?? globalThis.fetch)(jar, {
      method: "HEAD",
      signal: AbortSignal.timeout(session.options.timeoutMs ?? 10000),
    }).catch(() => null);
    if (res?.status !== 200) {
      return {
        ...result,
        status: "partial",
        reason: "Exact Central JAR unavailable",
      };
    }
    result.evidence.artifacts = "jar-available";
  }
  const language = item.manifest?.split("/")[0];
  const file = `publish-${language}.yml`;
  const incomplete = {
    ...result,
    status: "unverified",
    reason: "Cannot verify the declared release at the recovered commit",
  };
  if (
    !["java", "kotlin"].includes(language) ||
    !retry.head_sha ||
    !item.workflow_callees?.some((c) => c.split(" -> ").includes(file))
  ) {
    return incomplete;
  }
  const source = await readFile(
    path.join(session.options.repository, ".github/workflows", file),
    "utf8",
  ).catch(() => "");
  if (
    !source.includes(`TAG="${language}_\${PACKAGE_VERSION}"`) ||
    !source.includes('gh release create "$TAG"')
  ) {
    return incomplete;
  }
  const tag = `${language}_${version}`;
  const base = `/repos/${repositorySlug(session.plan.repository)}`;
  const { rest } = services(session);
  const doc = await rest
    .request(`${base}/releases/tags/${tag}`)
    .catch(() => null);
  const commit = await rest.request(`${base}/commits/${tag}`).catch(() => null);
  if (
    doc?.tag_name !== tag ||
    doc.draft !== false ||
    commit?.sha !== retry.head_sha
  ) {
    return incomplete;
  }
  result.evidence.release = { tag, commit: commit.sha };
  return result;
}

/** Reads both displayed fields of the Central token dialog; never logged. */
export const READ_CENTRAL_PAIR = `(${readCentralPair})()`;

/** Pressing Enter is never verification. */
async function manualPrerequisite(session, step) {
  console.log(step.description);
  if (step.url) {
    console.log(`  ${step.url}`);
  }
  return {
    status: "manual-prerequisite",
    reason: "no automated read-back evidence",
  };
}

async function centralExpiry(github, slug, names) {
  if (!github.variables) {
    return { status: "unknown" };
  }
  const values = await Promise.all(
    names.map(async (name) => {
      const value = await github
        .variables({ repo: slug })
        .get(`${name}_EXPIRES_AT`)
        .catch(() => null);
      return value?.value ?? null;
    }),
  );
  return values.every(
    (value) =>
      value && value === values[0] && Number.isFinite(Date.parse(value)),
  )
    ? {
        status: "recorded",
        expires_at: values[0],
        expired: Date.parse(values[0]) <= Date.now(),
      }
    : { status: "unknown" };
}
