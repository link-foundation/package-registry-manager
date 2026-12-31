import { githubPages } from "./github-pages.mjs";
import { cachedRead } from "./nuget-proof.mjs";

function pairNames(pkg) {
  const entries = pkg.credential_requirements?.secrets;
  return entries
    ? ["central-username", "central-token"].map(
        (role) => entries.find((e) => e.role === role)?.secret,
      )
    : ["CENTRAL_USERNAME", "CENTRAL_TOKEN"];
}

async function artifact(pkg, version, fetch) {
  const [group, id] = pkg.name.split(":");
  if (
    !/^[\w-]+(?:\.[\w-]+)*:[\w.-]+$/.test(pkg.name) ||
    !/^\w[\w.+-]*$/.test(version)
  ) {
    return "unknown";
  }
  const base = `https://repo1.maven.org/maven2/${group.replaceAll(".", "/")}/${id}/${version}/${id}-${version}`;
  for (const suffix of ["pom", pkg.gradle?.multiplatform ? "module" : "jar"]) {
    const res = await fetch(`${base}.${suffix}`, {
      method: "HEAD",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 200) {
      return suffix === "pom" ? "published" : "partial";
    }
    if (res.status !== 404) {
      return "unknown";
    }
  }
  return "missing";
}

function matchesManifest(pkg, version, source) {
  const [group, id] = pkg.name.split(":");
  if (pkg.manifest.endsWith("pom.xml")) {
    const project = source
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<parent>[\s\S]*?<\/parent>/g, " ")
      .split(/<(?:dependencies|build|profiles)>/)[0];
    return (
      /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(project)?.[1] === group &&
      /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(project)?.[1] === id &&
      /<version>\s*([^<\s]+)\s*<\/version>/.exec(project)?.[1] === version
    );
  }
  const coordinates =
    /^\s*coordinates\(\s*["']([^"']+)["'],\s*["']([^"']+)["'],\s*(version(?:\.toString\(\))?|["'][^"']+["'])\s*\)/m.exec(
      source,
    );
  return (
    coordinates?.[1] === group &&
    coordinates[2] === id &&
    (coordinates[3].startsWith("version")
      ? /^version\s*=\s*["']([^"']+)/m.exec(source)?.[1]
      : coordinates[3].slice(1, -1)) === version
  );
}

function reference(value) {
  return /^\s*\${{\s*secrets\.([\w]+)\s*\}\}\s*$/i
    .exec(value)?.[1]
    ?.toUpperCase();
}

// Follow secret renames at each reusable workflow boundary. Environment
// overrides and dynamic job names cannot establish shared repository secrets.
async function consumer(pkg, chain, load, parse, pair) {
  const files = [pkg.workflow, ...chain.split(" -> ")];
  const leaf = files.pop();
  const labels = [];
  let names = pair;
  for (const [index, file] of files.entries()) {
    if (!/^[\w.-]+\.ya?ml$/.test(file)) {
      return;
    }
    const doc = parse(await load(`.github/workflows/${file}`));
    const next = files[index + 1];
    const matches = Object.entries(doc.jobs).filter(([id, job]) =>
      next ? job.uses === `./.github/workflows/${next}` : id === leaf,
    );
    if (matches.length !== 1) {
      return;
    }
    const [[key, job]] = matches;
    if (job.environment || job.strategy || job.name?.includes("$")) {
      return;
    }
    labels.push(job.name ?? key);
    if (next) {
      if (job.secrets !== "inherit") {
        names = names.map((name) =>
          Object.keys(job.secrets ?? {}).find(
            (k) => reference(job.secrets[k]) === name,
          ),
        );
      }
      if (names.some((n) => !n)) {
        return;
      }
      continue;
    }
    const steps = job.steps?.filter((step) => {
      const env = { ...doc.env, ...job.env, ...step.env, ...step.with };
      const refs = Object.values(env).map(reference);
      const dir =
        step["working-directory"] ??
        job.defaults?.run?.["working-directory"] ??
        doc.defaults?.run?.["working-directory"] ??
        ".";
      return (
        dir.replace(/^\.\//, "") ===
          (pkg.manifest.split("/").slice(0, -1).join("/") || ".") &&
        names.every((n) => refs.includes(n)) &&
        /publish|deploy|upload/i.test(step.name)
      );
    });
    if (steps?.length) {
      return {
        name: labels.join(" / "),
        files,
        steps: steps.map((s) => s.name),
      };
    }
  }
}

function diagnosis(log, pair) {
  if (
    /invalid (?:user )?token|401.*unauthorized|403.*forbidden|authentication failed|(?:HTTP|status(?: code)?)[: ]+401\b/i.test(
      log,
    )
  ) {
    return "invalid-token";
  }
  if (
    pair.some((n) => log.includes(n)) &&
    /missing secret|secret is missing|not set|missing credentials/i.test(log)
  ) {
    return "missing-pair";
  }
  if (
    /(?:unable to|could not|failed to) upload (?:the )?bundle|upload failed/i.test(
      log,
    )
  ) {
    return "upload-failed";
  }
}

async function trace(pkg, ctx) {
  const { github, slug, branch, tip, parse, cache, read, base } = ctx;
  const version = pkg.expected_version ?? pkg.version;
  const pair = pairNames(pkg);
  const result = {
    coordinate: pkg.name,
    version,
    workflow: pkg.workflow,
    status: "unknown",
    signing: "preserve",
  };
  if (
    !version ||
    !pkg.workflow ||
    !pair.every((n) => typeof n === "string" && /^[A-Z_][A-Z_0-9]*$/.test(n)) ||
    pair[0] === pair[1] ||
    !/^([\w.-]+\/)*(pom\.xml|build\.gradle(?:\.kts)?)$/.test(pkg.manifest) ||
    pkg.manifest.includes("..")
  ) {
    return result;
  }
  if (pkg.expected_version_exists === true || pkg.state === "published") {
    return { ...result, status: "published" };
  }
  if (pkg.state === "processing") {
    return { ...result, status: pkg.state };
  }
  const state = await artifact(pkg, version, ctx.fetch ?? globalThis.fetch);
  if (state !== "missing") {
    return { ...result, status: state };
  }
  const runs = await cachedRead(cache, `runs:${pkg.workflow}`, () =>
    github.runs.list(slug, {
      workflow: pkg.workflow,
      branch,
      event: "push",
      limit: 100,
    }),
  );
  for (const run of runs) {
    if (
      run.event !== "push" ||
      run.head_branch !== branch ||
      run.path !== `.github/workflows/${pkg.workflow}` ||
      !Number.isSafeInteger(run.run_attempt) ||
      !run.head_sha
    ) {
      continue;
    }
    const load = async (file) =>
      Buffer.from(
        (await read(`${base}/contents/${file}?ref=${run.head_sha}`)).content,
        "base64",
      ).toString();
    if (!matchesManifest(pkg, version, await load(pkg.manifest))) {
      continue;
    }
    const consumers = [];
    for (const chain of pkg.workflow_callees?.length
      ? pkg.workflow_callees
      : (pkg.workflow_jobs ?? [])) {
      const found = await consumer(pkg, chain, load, parse, pair);
      if (found) {
        consumers.push(found);
      }
    }
    if (!consumers.length) {
      continue;
    }
    const attemptUrl = (n) =>
      `https://github.com/${slug}/actions/runs/${run.id}/attempts/${n}`;
    // Attempts may show only carried-over jobs while runners are queued.
    if (run.status !== "completed") {
      const queued = run.check_suite_id
        ? await githubPages(
            (url) => read(`${url}&status=queued`),
            `${base}/check-suites/${run.check_suite_id}/check-runs`,
            "check_runs",
          ).catch(() => [])
        : [];
      const check = queued.find(
        (c) =>
          c.status === "queued" &&
          consumers.some((target) => target.name === c.name),
      );
      const waiting = check || run.status === "queued";
      return {
        ...result,
        run_id: run.id,
        attempt: run.run_attempt,
        attempt_url: attemptUrl(run.run_attempt),
        job_id: check?.id,
        status: waiting ? "queued" : "pending",
        reason: waiting
          ? "Waiting for a runner. No credential rejection is established."
          : "Publishing attempt still active. Wait for completion before recovery.",
      };
    }
    if (pkg.state === "pending") {
      return { ...result, status: "pending" };
    }
    for (let attempt = run.run_attempt; attempt >= 1; attempt--) {
      const jobs = await githubPages(
        read,
        `${base}/actions/runs/${run.id}/attempts/${attempt}/jobs`,
        "jobs",
        cache,
      );
      const matched = jobs.filter(
        (j) =>
          consumers.some((c) => c.name === j.name) &&
          j.conclusion !== "skipped",
      );
      if (!matched.length) {
        continue;
      }
      const job = matched[0];
      const target = consumers.find((c) => c.name === job.name);
      const evidence = {
        ...result,
        run_id: run.id,
        head_sha: run.head_sha,
        attempt,
        attempt_url: attemptUrl(attempt),
        latest_attempt: run.run_attempt,
        job_id: job.id,
        pair,
        workflow_path: target.files,
        job: target.name,
        artifact: "missing",
      };
      if (
        matched.length !== 1 ||
        run.conclusion !== "failure" ||
        job.conclusion !== "failure" ||
        !job.steps?.some(
          (s) => s.conclusion === "failure" && target.steps.includes(s.name),
        )
      ) {
        return evidence;
      }
      const cause = diagnosis(await github.runs.jobLog(slug, job.id), pair);
      if (!cause) {
        return evidence;
      }
      evidence.cause = cause;
      if (tip !== run.head_sha) {
        const diff = await read(`${base}/compare/${run.head_sha}...${tip}`);
        const dir = pkg.manifest.slice(0, pkg.manifest.lastIndexOf("/") + 1);
        const relevant = (file) =>
          file.startsWith(dir) ||
          target.files.some((f) => file === `.github/workflows/${f}`) ||
          /^(?:\.github\/actions|scripts|gradle|\.mvn)\//.test(file);
        if (
          diff.status !== "ahead" ||
          !Array.isArray(diff.files) ||
          diff.files.length >= 300 ||
          diff.files.some(
            (f) =>
              relevant(f.filename) ||
              (f.previous_filename && relevant(f.previous_filename)),
          )
        ) {
          return {
            ...evidence,
            status: "new-push-required",
            reason:
              "Publishing inputs changed or ancestry is unproven. Push the reviewed sources and workflow again.",
          };
        }
      }
      for (const name of pair) {
        const meta = await cachedRead(cache, `secret:${name}`, () =>
          github.secrets({ repo: slug }).getMetadata(name),
        );
        if (!meta && cause === "missing-pair") {
          continue;
        }
        if (
          !meta ||
          !Number.isFinite(Date.parse(meta.updated_at)) ||
          !Number.isFinite(Date.parse(job.started_at))
        ) {
          return evidence;
        }
        if (Date.parse(meta.updated_at) >= Date.parse(job.started_at)) {
          return {
            ...evidence,
            status: "pair-changed",
            reason:
              "Central secrets changed after this failure. Check a newer publishing push before replacing them.",
          };
        }
      }
      return { ...evidence, status: "candidate" };
    }
  }
  return {
    ...result,
    reason:
      "No eligible publishing push found for this version. Check the release gates before a new push.",
  };
}

// Return only public identifiers and fixed diagnoses. No logs or secret values.
export async function centralRecovery(input) {
  const cache = new Map();
  const read = (url) =>
    cachedRead(cache, url, () => input.github.rest.request(url));
  const ctx = { ...input, base: `/repos/${input.slug}`, cache, read };
  const plans = [];
  for (const pkg of input.packages.filter(
    (p) =>
      p.registry === "maven-central" &&
      p.state !== "excluded" &&
      p.publishable !== false,
  )) {
    plans.push(
      await trace(pkg, ctx).catch(() => ({
        coordinate: pkg.name,
        status: "unknown",
        reason: "Central recovery evidence unavailable",
      })),
    );
  }
  for (const plan of plans) {
    if (plan.status !== "candidate") {
      continue;
    }
    if (plan.cause === "upload-failed") {
      const sibling = plans.find(
        (p) =>
          p.run_id === plan.run_id &&
          p.attempt === plan.attempt &&
          p.cause === "invalid-token" &&
          ["candidate", "replace-pair"].includes(p.status) &&
          p.pair.join() === plan.pair.join(),
      );
      if (!sibling) {
        plan.status = "unknown";
        continue;
      }
      plan.cause = "shared-pair";
      plan.evidence_job = sibling.job_id;
    }
    plan.status = "replace-pair";
    plan.pair_evidence =
      plan.cause === "missing-pair"
        ? "missing"
        : "both fields predate the failed upload";
    plan.action = `Run ${plan.run_id}, attempt ${plan.attempt}, job ${plan.job_id} (${plan.cause}). Verify Portal ownership, then authorize PRM_REPLACE_CENTRAL_PAIR=${input.slug} to replace ${plan.pair.join(" + ")} together. Preserve the signing key. Retry only the missing publication after read-back.`;
  }
  return plans;
}

// Read immediately before the pair write, then recheck the immutable
// selection against the live branch, attempts and artifacts before repair.
export async function centralSelection(input, github, parse) {
  const { slug, packages, names, previous } = input;
  const root = `/repos/${slug}`;
  const branch = (await github.rest.request(root)).default_branch;
  const tip = (
    await github.rest.request(`${root}/commits/${encodeURIComponent(branch)}`)
  ).sha;
  if (!tip || !branch) {
    return { status: "unknown" };
  }
  if (previous) {
    if (
      previous.tip !== tip ||
      previous.branch !== branch ||
      previous.status !== "eligible"
    ) {
      return { status: "unknown" };
    }
    const run = await github.runs.get(slug, previous.run_id);
    if (
      run.head_sha !== previous.head_sha ||
      run.run_attempt !== previous.latest_attempt ||
      run.status !== "completed" ||
      run.conclusion !== "failure" ||
      run.event !== "push" ||
      run.head_branch !== branch
    ) {
      return { status: "unknown" };
    }
    const jobs = [];
    for (const target of previous.targets) {
      const pkg = packages.find(
        (p) => p.name === target.coordinate && p.version === target.version,
      );
      if (
        pkg &&
        (await artifact(
          pkg,
          target.version,
          input.fetch ?? globalThis.fetch,
        )) === "missing"
      ) {
        jobs.push(target.job_id);
      }
    }
    return jobs.length ? { ...previous, jobs } : { status: "not-needed" };
  }
  const plans = await centralRecovery({ ...input, github, parse, branch, tip });
  const targets = plans.filter(
    (p) => p.status === "replace-pair" && p.pair.join() === names.join(),
  );
  const first =
    targets.find((p) => p.coordinate === input.coordinate) ?? targets[0];
  if (!first) {
    return { status: "not-run", plans };
  }
  const { workflow, run_id, head_sha, latest_attempt } = first;
  if (
    input.ownership &&
    targets.some((target) => {
      const group = target.coordinate.split(":")[0];
      return !(
        input.ownership.verified_groups ?? [
          input.ownership.group_id ?? input.ownership.namespace,
        ]
      ).includes(group);
    })
  ) {
    return {
      status: "unknown",
      reason: "Verify the namespace for every selected publication",
    };
  }
  const current = await github.runs.get(slug, run_id);
  if (
    current.head_sha !== head_sha ||
    current.run_attempt !== latest_attempt ||
    current.status !== "completed" ||
    current.conclusion !== "failure"
  ) {
    return { status: "unknown" };
  }
  return {
    status: "eligible",
    branch,
    tip,
    workflow,
    run_id,
    head_sha,
    latest_attempt,
    targets: targets.filter((p) => p.run_id === run_id),
  };
}
