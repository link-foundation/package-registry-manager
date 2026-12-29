import path from "node:path";
import { readdir, readFile, lstat } from "node:fs/promises";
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

// Inventory is independent of package discovery. No recipes or scripts are run.
export async function inventory(root, items = []) {
  const files = [],
    providers = new Map(),
    workflows = [],
    scripts = [];
  let cache = false,
    upload = false;
  async function walk(directory, depth) {
    if (depth > 16 || files.length > 10000) {
      return;
    }
    for (const entry of await readdir(path.join(root, directory), {
      withFileTypes: true,
    })) {
      const name = entry.name;
      const relative = path.posix.join(directory, name);
      if (
        entry.isDirectory() &&
        !ignored.has(name) &&
        (!name.startsWith(".") || name === ".github")
      ) {
        await walk(relative, depth + 1);
      }
      if (!entry.isFile()) {
        continue;
      }
      if (/^(conanfile\.(txt|py)|conan\.lock)$/i.test(name)) {
        files.push(relative);
      }
      const workflow =
        relative.startsWith(".github/workflows/") && /\.ya?ml$/.test(name);
      if (!workflow && !/\.(sh|bash|py|ps1|m?js|ya?ml|bat|cmake)$/.test(name)) {
        continue;
      }
      if (
        !workflow &&
        !/conan|audit|scripts\/|\.github\/actions\/|\.(sh|bash|ps1|bat|cmake)$|^[^/]+\.(py|m?js)$/i.test(
          relative,
        )
      ) {
        continue;
      }
      const file = path.join(root, relative);
      if ((await lstat(file)).size > 524288) {
        continue;
      }
      const source = (await readFile(file, "utf8")).replace(/^\s*#.*$/gm, "");
      if (workflow) {
        workflows.push({ name, source });
        cache ||= /conan\s+cache\s+save/i.test(source);
        upload ||= /conan\s+upload/i.test(source);
      }
      const names = new Set(
        [...source.matchAll(/CONAN_AUDIT_PROVIDER_TOKEN_([A-Z0-9_]+)/g)].map(
          (m) => m[1],
        ),
      );
      for (const match of source.matchAll(
        /conan["']?[,\s"']+audit\b[^\n]*?(?:--provider|-p)[=\s]+([\w]+)/gi,
      )) {
        names.add(match[1].toUpperCase());
      }
      if (
        !names.size &&
        /(?:^|[\s"'=])conan["']?[,\s"']+audit\b(?:["',\s]|$)|uses:\s+[^\s]*(?:audit[-_]conan|conan[-_]audit)/im.test(
          source,
        )
      ) {
        names.add("CONANCENTER");
      }
      for (const provider of names) {
        if (!providers.has(provider)) {
          providers.set(provider, new Set());
        }
        providers.get(provider).add(relative);
        if (!workflow) {
          scripts.push({ relative, provider });
        }
      }
    }
  }
  await walk("", 0);
  const recipes = items.filter(
    (p) => p.registry === "conan" && p.publishable !== false,
  );
  const integrations = [];
  if (files.length || recipes.length) {
    integrations.push({
      kind: "conan",
      channel: recipes.length
        ? upload
          ? "remote"
          : cache
            ? "release-cache"
            : "recipe"
        : "dependency-only",
      files: files.sort(),
      remote_upload: upload,
      cache_archive: cache,
      publication: "unknown",
    });
  }
  for (const [provider, sources] of providers) {
    const matches = new Set(
      workflows
        .filter(
          (w) =>
            sources.has(`.github/workflows/${w.name}`) ||
            scripts.some(
              (s) => s.provider === provider && w.source.includes(s.relative),
            ),
        )
        .map((w) => w.name),
    );
    for (let i = 0; i < workflows.length; i++) {
      const before = matches.size;
      for (const w of workflows) {
        if (
          [...matches].some((name) =>
            w.source.includes(`.github/workflows/${name}`),
          )
        ) {
          matches.add(w.name);
        }
      }
      if (matches.size === before) {
        break;
      }
    }
    integrations.push({
      kind: "conan-audit",
      provider,
      secret: tokenPrefix + provider,
      sources: [...sources].sort(),
      locks: files.filter((f) => f.endsWith("conan.lock")).sort(),
      workflows: [...matches].sort(),
      status: "unknown",
      registration:
        provider === "CONANCENTER"
          ? "https://conan.io/audit/register"
          : "provider-managed",
      steps: [
        "check-effective-secret",
        "verify-activation",
        "deliver-repository-secret",
        "verify-audit",
      ],
    });
  }
  return integrations;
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

function auditTargets(jobs, secret) {
  return Object.entries(jobs ?? {}).filter(([, target]) => {
    const secrets = new Set(
      JSON.stringify(target).match(/CONAN_AUDIT_PROVIDER_TOKEN_[A-Z0-9_]+/g),
    );
    return secrets.size === 1 && secrets.has(secret);
  });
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
  const targets = auditTargets(config.jobs, integration.secret);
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
  if (tokens.length && !tokens.includes(integration.secret)) {
    return { status: "unavailable" };
  }
  const status = auditVerdict(job, log);
  return {
    status,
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
  const targets = auditTargets(doc.jobs, integration.secret);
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
    return response(scan.status, { scope, scan, evidence: current });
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
