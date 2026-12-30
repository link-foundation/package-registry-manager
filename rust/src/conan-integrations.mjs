import { references, coverage, scannerCoverage } from "./conan-coverage.mjs";
import { relatedSettings } from "./jfrog.mjs";
import { successfulStep } from "./jfrog-runtime.mjs";
import path from "node:path";
import { readdir } from "node:fs/promises";
import { auditVerdict, branchReader } from "./branch-health.mjs";

const ignored = new Set([
  ".git",
  "node_modules",
  ".venv",
  "target",
  "build",
  "vendor",
  "fixtures",
  "dev",
  "dist",
  "__pycache__",
]);
const tokenPrefix = "CONAN_AUDIT_PROVIDER_TOKEN_";

import { traceJobs, localSource } from "./conan-evidence.mjs";
// Inventory is independent of package discovery. No recipes or scripts are run.
export async function inventory(root, items = [], input = {}) {
  const files = [],
    rows = [],
    callers = new Map();
  const read = localSource(root);
  async function walk(directory, depth) {
    if (depth > 16 || files.length > 10000) {
      return;
    }
    for (const entry of await readdir(path.join(root, directory), {
      withFileTypes: true,
    })) {
      const name = entry.name;
      const relative = path.posix.join(directory, name);
      if (entry.isDirectory() && !ignored.has(name) && !name.startsWith(".")) {
        await walk(relative, depth + 1);
      }
      if (entry.isFile() && /^(conanfile\.(txt|py)|conan\.lock)$/i.test(name)) {
        files.push(relative);
      }
    }
  }
  await walk("", 0);
  const local = input.workflowDocuments;
  const parse = local ? null : (await import("yaml")).parse;
  const directory = ".github/workflows";
  const names = local
    ? Object.keys(local)
    : await readdir(path.join(root, directory)).catch(() => []);
  for (const name of names.sort()) {
    if (!/^[\w.-]+\.ya?ml$/.test(name)) {
      continue;
    }
    let doc;
    try {
      doc = local
        ? local[name]
        : parse((await read(`${directory}/${name}`)) ?? "");
    } catch {
      continue;
    }
    for (const job of Object.values(doc?.jobs ?? {})) {
      const used = /^\.\/?\.github\/workflows\/([\w.-]+)$/.exec(job?.uses)?.[1];
      if (used && job.if !== false) {
        callers.set(name, used);
      }
    }
    rows.push(...(await traceJobs(doc, name, read)));
  }
  const recipes = items.filter(
    (p) => p.registry === "conan" && p.publishable !== false,
  );
  const external = rows
    .filter((r) => r.builds.some((b) => b.command === "create"))
    .flatMap((r) => r.external_recipes);
  const uploads = rows.filter((r) => r.uploads.length);
  const cache = rows.flatMap((r) => r.cache);
  const builds = rows.flatMap((r) => r.builds);
  const result = [];
  if (
    files.length ||
    recipes.length ||
    builds.length ||
    uploads.length ||
    cache.length
  ) {
    result.push({
      kind: "conan",
      channel: uploads.length
        ? "remote"
        : cache.includes("save")
          ? "release-cache"
          : recipes.length || external.length
            ? "recipe"
            : "dependency-only",
      files: files.sort(),
      external_recipes: external,
      builds,
      remote_upload: !!uploads.length,
      upload_jobs: uploads,
      cache_archive: cache.includes("save"),
      cache_restore: cache.includes("restore"),
      cache_integrity: cache.includes("check-integrity"),
      publication: "unknown",
      automation: "unverified",
      ci: { status: "unknown" },
    });
  }
  const locks = files.filter((f) => f.endsWith("conan.lock"));
  const expected = await references(root, locks).catch(() => ({
    runtime: [],
    build: [],
    unmapped: ["unreadable-lockfile"],
  }));
  const providers = new Map();
  for (const row of rows) {
    for (const audit of row.audits) {
      if (!providers.has(audit.provider)) {
        providers.set(audit.provider, []);
      }
      providers
        .get(audit.provider)
        .push({ ...audit, workflow: row.workflow, job: row.job });
    }
  }
  for (const [provider, targets] of providers) {
    const matches = new Set(targets.map((t) => t.workflow));
    for (let i = 0; i < callers.size; i++) {
      for (const [caller, used] of callers) {
        if (matches.has(used)) {
          matches.add(caller);
        }
      }
    }
    const modes = new Set(targets.map((t) => t.mode));
    const mode = modes.size === 1 ? targets[0].mode : "ambiguous";
    const center = provider === "CONANCENTER";
    result.push({
      kind: "conan-audit",
      provider,
      mode,
      targets,
      service: center ? "ConanCenter" : "JFrog Advanced Security with Curation",
      secret: mode === "token" ? tokenPrefix + provider : undefined,
      sources: [...new Set(targets.map((t) => t.source))].sort(),
      locks,
      coverage: coverage(expected),
      workflows: [...matches].sort(),
      status: "unknown",
      registration: center
        ? "https://conan.io/audit/register"
        : "provider-managed",
      steps:
        mode === "token"
          ? [
              "check-effective-secret",
              "verify-activation",
              "deliver-repository-secret",
              "verify-audit",
            ]
          : [
              "verify-provider",
              "verify-trusted-exchange",
              "verify-effective-access",
              "verify-complete-audit",
            ],
    });
  }
  let scans = input.scans;
  if (!scans && rows.some((r) => r.scanners.length)) {
    try {
      scans = JSON.parse(
        (await read(".package-registry-manager-scans.json")) ?? "null",
      );
    } catch {
      /* An invalid report supplies no evidence. */
    }
  }
  for (const row of rows) {
    for (const scanner of row.scanners) {
      result.push({
        kind: "independent-scanner",
        coverage: scannerCoverage(
          expected,
          scans?.[row.workflow]?.[row.job]?.[scanner],
        ),
        scanner,
        workflow: row.workflow,
        job: row.job,
        status: "unverified",
      });
    }
  }
  const exchanges = rows.filter((r) => r.exchanges.length);
  if (exchanges.length) {
    result.push({
      kind: "jfrog",
      jobs: exchanges,
      actual: relatedSettings(input.tenant, exchanges, input.slug),
      status: "unverified",
    });
  }
  return result;
}

export async function effectiveSecret(github, slug, name, environment) {
  for (const scope of [
    ...(environment ? [{ repo: slug, environment }] : []),
    { repo: slug },
  ]) {
    const metadata = await github.secrets(scope).getMetadata(name);
    if (metadata) {
      return {
        scope: scope.environment ? "environment" : "repository",
        updated: metadata.updated_at,
      };
    }
  }
  for (let page = 1; page <= 10; page++) {
    const doc = await github.rest.request(
      `/repos/${slug}/actions/organization-secrets?per_page=100&page=${page}`,
    );
    const found = doc.secrets.find((s) => s.name === name);
    if (found) {
      return { scope: "organization", updated: found.updated_at };
    }
    if (doc.secrets.length < 100) {
      return { scope: "missing" };
    }
  }
  throw new Error("Incomplete secret metadata");
}

async function auditTargets(doc, integration, run, read) {
  const name = run.path.split("/").at(-1);
  const jobs = await traceJobs(doc, name, async (file) => {
    const data = await read(file);
    return data?.content
      ? Buffer.from(data.content, "base64").toString("utf8")
      : undefined;
  });
  return jobs
    .filter(
      (row) =>
        !row.uploads.length &&
        row.audits.length === 1 &&
        row.audits[0].provider === integration.provider &&
        row.audits[0].mode === integration.mode,
    )
    .map((row) => [row.job, doc.jobs[row.job], row.audits[0]]);
}

function matchesJob(key, target, name) {
  const label = target.name ?? key;
  return (
    label === name || (label.includes("${{") && label.includes(`'${name}'`))
  );
}

export async function auditRun(github, slug, integration, parse) {
  const reader = branchReader(github, slug);
  const branch = (await reader.read(`/repos/${slug}`)).default_branch;
  const tip = (
    await reader.read(`/repos/${slug}/commits/${encodeURIComponent(branch)}`)
  ).sha;
  const list = await reader.history(branch);
  const run = list.find(
    (r) =>
      integration.workflows.includes(r.path?.split("/").at(-1)) &&
      r.head_branch === branch &&
      ["push", "workflow_dispatch", "schedule"].includes(r.event),
  );
  if (!run || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(run.path)) {
    return { status: "unavailable" };
  }
  // A successful sibling audit in the same workflow is not proof for this
  // provider. Resolve the exact job and its secret scope at the run revision.
  const file = await reader.read(
    `/repos/${slug}/contents/${run.path}?ref=${run.head_sha}`,
  );
  const yaml = parse ?? (await import("yaml")).parse;
  const config = yaml(Buffer.from(file.content, "base64").toString("utf8"));
  const targets = await auditTargets(config, integration, run, (f) =>
    reader.read(`/repos/${slug}/contents/${f}?ref=${run.head_sha}`),
  );
  if (!targets.length) {
    return { status: "unavailable" };
  }
  const jobs = await reader.jobs(run);
  const audits = jobs.filter((j) =>
    targets.some(([key, target]) => matchesJob(key, target, j.name)),
  );
  if (audits.length !== 1) {
    return { status: "unavailable" };
  }
  const job = audits[0];
  const matches = targets.filter(([key, target]) =>
    matchesJob(key, target, job.name),
  );
  if (matches.length !== 1) {
    return { status: "unavailable" };
  }
  const target = matches[0][1];
  const environment = target.environment?.name ?? target.environment;
  if (
    environment &&
    (typeof environment !== "string" || environment.includes("${{"))
  ) {
    return { status: "environment-unverified" };
  }
  const log = job.conclusion === "failure" ? await reader.log(job.id) : "";
  const tokens = log.match(/CONAN_AUDIT_PROVIDER_TOKEN_[A-Z0-9_]+/g) ?? [];
  if (
    integration.secret &&
    tokens.length &&
    !tokens.includes(integration.secret)
  ) {
    return { status: "unavailable" };
  }
  const invocation = matches[0][2];
  let status = auditVerdict(job, log);
  if (
    job.status === "in_progress" &&
    invocation.mode === "oidc" &&
    invocation.exchange?.permission &&
    successfulStep(job, target.steps[invocation.exchange.step]) &&
    !job.steps?.some(
      (step) =>
        step.name === target.steps[invocation.step]?.name &&
        ["skipped", "failure", "cancelled"].includes(step.conclusion),
    )
  ) {
    status = "exchange-in-progress";
  }
  if (job.conclusion === "success") {
    const scan = target.steps[invocation.step];
    if (!successfulStep(job, scan)) {
      status = "inventory-only";
    } else if (invocation.mode === "oidc") {
      const ex = invocation.exchange;
      status =
        ex?.permission &&
        ex.provider &&
        ex.audience &&
        ex.tenant &&
        successfulStep(job, target.steps[ex.step]) &&
        run.head_sha === tip
          ? "exchange-observed"
          : "exchange-unverified";
    } else if (
      invocation.scope === "runtime" &&
      integration.coverage?.expected.build.length
    ) {
      status = "incomplete-coverage";
    }
  }
  return {
    status,
    invocation,
    key: matches[0][0],
    run: run.id,
    attempt: run.run_attempt,
    job: job.id,
    sha: run.head_sha,
    tip,
    branch,
    workflow: run.path,
    environment,
    completed: job.completed_at,
  };
}

export async function retryAudit(
  github,
  slug,
  integration,
  evidence,
  parse,
  before = async () => {},
) {
  const { sha, tip, run, attempt, job, workflow, branch } = evidence;
  if (
    !run ||
    !job ||
    !attempt ||
    sha !== tip ||
    !["missing-token", "activation-pending", "access-denied"].includes(
      evidence.status,
    )
  ) {
    return false;
  }
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflow)) {
    return false;
  }
  const file = await github.rest.request(
    `/repos/${slug}/contents/${workflow}?ref=${sha}`,
  );
  const doc = parse(Buffer.from(file.content, "base64").toString("utf8"));
  const jobs = Object.entries(doc.jobs);
  const targets = await auditTargets(
    doc,
    integration,
    { path: workflow },
    (f) => github.rest.request(`/repos/${slug}/contents/${f}?ref=${sha}`),
  );
  if (targets.length !== 1) {
    return false;
  }
  const [key, target] = targets[0];
  // GitHub reruns descendants too. Only permit an isolated leaf audit.
  if (
    target.uses ||
    !/native-audit|conan[-_ ]audit|native provider audit/i.test(
      `${key} ${target.name}`,
    ) ||
    /publish|conan upload|nuget push|release create/i.test(
      JSON.stringify(target),
    ) ||
    jobs.some(([, j]) => [j.needs].flat().includes(key))
  ) {
    return false;
  }
  const fresh = await github.runs.get(slug, run);
  const head = await github.rest.request(
    `/repos/${slug}/commits/${encodeURIComponent(branch)}`,
  );
  if (
    head.sha !== tip ||
    fresh.head_sha !== sha ||
    fresh.run_attempt !== attempt ||
    fresh.status !== "completed" ||
    fresh.conclusion !== "failure" ||
    fresh.path !== workflow
  ) {
    return false;
  }
  const actual = await github.rest.request(
    `/repos/${slug}/actions/jobs/${job}`,
  );
  if (
    actual.run_id !== run ||
    actual.run_attempt !== attempt ||
    actual.head_sha !== sha ||
    actual.conclusion !== "failure" ||
    !/^(?:Native provider audit|Conan audit|Audit Conan)$/i.test(actual.name) ||
    !matchesJob(key, target, actual.name)
  ) {
    return false;
  }
  await before();
  await github.rest.request(`/repos/${slug}/actions/jobs/${job}/rerun`, {
    method: "POST",
  });
  return true;
}

export async function setupAudit(integration, io, options = {}) {
  const response = (status, detail = {}) => ({
    ...integration,
    status,
    ...detail,
  });
  if (!options.execute) {
    return response("planned");
  }
  if (integration.mode && integration.mode !== "token") {
    return response("runtime-verification-required");
  }
  const current = await io.evidence();
  if (current.status === "environment-unverified") {
    return response(current.status);
  }
  const effective = await io.effective();
  const complete = ["clean", "findings", "completed"].includes(current.status);
  const stale = complete && current.sha && current.sha !== current.tip;
  const newer = Date.parse(effective.updated) > Date.parse(current.completed);
  if (complete && !newer && effective.scope !== "missing" && !options.replace) {
    return response(stale ? "stale-revision" : current.status, {
      scope: effective.scope,
      evidence: current,
    });
  }
  let staged = await io.staged();
  let delivered = false;
  if (effective.scope === "missing" || options.replace || staged) {
    if (!staged) {
      if (options.replace && !options.replacement && !options.recover) {
        return response("replacement-required");
      }
      staged = options.replacement;
      if (!staged) {
        if (!options.register || integration.provider !== "CONANCENTER") {
          return response("missing-token");
        }
        if ((await io.pending()) && !io.resume) {
          return response("activation-pending");
        }
        staged = await io.register();
      }
      if (!staged) {
        return response("activation-pending");
      }
      if (options.replacement || !io.resume) {
        await io.stage(staged);
      }
    }
    const verdict = await io.verify(staged);
    if (verdict !== "activated") {
      return response(verdict);
    }
    if (effective.scope === "missing" || !(await io.delivered(staged))) {
      if (effective.scope !== "missing" && !options.replace) {
        return response("replacement-required");
      }
      await io.deliver(staged);
      if ((await io.effective()).scope === "missing") {
        return response("delivery-unverified");
      }
      delivered = true;
    }
    await io.clear();
  }
  const scan = io.scan;
  const scope = delivered ? (await io.effective()).scope : effective.scope;
  if ((delivered || newer) && (await io.retry(current))) {
    return response("verification-pending", { job: current.job, scan, scope });
  }
  if (scan) {
    return response(scan.status, {
      scope,
      scan,
      evidence: current,
      ...(io.coverage ? { coverage: io.coverage } : {}),
    });
  }
  return response(
    delivered
      ? "activated-audit-unverified"
      : newer
        ? "verification-pending"
        : current.status,
    {
      scope,
      evidence: current,
    },
  );
}
