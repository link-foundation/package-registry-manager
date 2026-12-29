// Shared with the Rust CLI. All GitHub traffic goes through its host gateway.
// Interpret only event, ref and declared input predicates. Never execute YAML.
function enabled(condition, context) {
  if (condition === undefined || condition === true) {
    return true;
  }
  if (typeof condition !== "string") {
    return false;
  }
  const expression = condition
    .trim()
    .replace(/^\$\{\{([\s\S]*)\}\}$/, "$1")
    .trim();
  // A condition on a preceding successful step is checked again after the run.
  const atoms = expression.replace(
    /!contains\(needs\.\*\.result,\s*'(failure|cancelled)'\)|!cancelled\(\)|success\(\)|always\(\)/g,
    "true",
  );
  function evaluate(text) {
    let depth = 0;
    for (const op of ["||", "&&"]) {
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "(") {
          depth++;
        }
        if (text[i] === ")") {
          depth--;
        }
        if (depth === 0 && text.startsWith(op, i)) {
          const left = evaluate(text.slice(0, i).trim()),
            right = evaluate(text.slice(i + 2).trim());
          return op === "||" ? left || right : left && right;
        }
      }
    }
    if (text.startsWith("(") && text.endsWith(")")) {
      return evaluate(text.slice(1, -1).trim());
    }
    if (text === "true") {
      return true;
    }
    if (/^(?:needs|steps)\.[\w.-]+\s*(?:==|!=)\s*'[^']*'$/.test(text)) {
      return true;
    }
    const match = text.match(
      /^([\w.-]+)(?:\s*(==|!=)\s*(?:'([^']*)'|"(.*?)"|(true|false)))?$/,
    );
    if (!match) {
      return false;
    }
    const key = match[1].replace(/^github\.event\.inputs\./, "inputs.");
    if (!Object.hasOwn(context, key)) {
      return false;
    }
    if (!match[2]) {
      return String(context[key]) === "true";
    }
    return (
      (String(context[key]) === (match[3] ?? match[4] ?? match[5])) ===
      (match[2] === "==")
    );
  }
  return evaluate(atoms);
}

// A job label and setup, dry-run or artifact-upload steps alone are
// insufficient. Use the detected publishing job and the effective step guard.
function uploadStep(text) {
  return (
    !/dry.run|preflight|smoke.test|setup|install|verify|artifact|check |preview/i.test(
      text,
    ) &&
    /\b(?:publish\w*|upload|deploy|push|twine|semantic-release|release-gem)\b|gh release create|action-gh-release|git tag|release[.]m?js/i.test(
      text,
    )
  );
}

const tools = {
  "crates-io": /cargo|crates/i,
  pypi: /pypi|twine|uv |poetry|hatch|flit|pdm /i,
  "go-modules": /git tag|goreleaser/i,
  packagist: /git tag|packagist/i,
  swiftpm: /swift|git tag|gh release|action-gh-release/i,
  "docker-hub": /docker/i,
  ghcr: /ghcr|docker/i,
  rubygems: /gem/i,
  jsr: /deno|jsr/i,
  "maven-central": /mvn|gradle|sonatype|maven/i,
  "vscode-marketplace": /vsce/i,
  "open-vsx": /ovsx/i,
  cmake: /gh release|action-gh-release|cpack/i,
  "chrome-web-store": /chrome.?web.?store/i,
};

export function releaseJobs(document, branch, event, { jobs, registry }) {
  const triggers = document.on;
  const configured =
    typeof triggers === "string"
      ? triggers === event
      : Array.isArray(triggers)
        ? triggers.includes(event)
        : Object.hasOwn(triggers ?? {}, event);
  if (!configured) {
    return [];
  }
  const config = triggers[event] ?? {};
  const context = {
    "github.ref": `refs/heads/${branch}`,
    "github.ref_name": branch,
    "github.event_name": event,
  };
  if (event === "push") {
    if (
      config.paths ||
      config.branches?.some((b) => b.startsWith("!")) ||
      config["paths-ignore"] ||
      config["branches-ignore"] ||
      (config.tags && !config.branches)
    ) {
      return [];
    }
    if (
      config.branches &&
      ![branch, "**", "*"].some((b) => config.branches.includes(b))
    ) {
      return [];
    }
  } else {
    for (const [name, input] of Object.entries(config.inputs ?? {})) {
      if (
        (input.required || input.type === "choice" || input.options) &&
        (input.default === undefined || input.default === null)
      ) {
        return [];
      }
      if (
        input.default !== undefined &&
        input.default !== null &&
        input.options &&
        !input.options.includes(input.default)
      ) {
        return [];
      }
      context[`inputs.${name}`] = input.default ?? "";
    }
    // Instant publishing can bypass changeset consumption.
    if (
      /^(checks?(?:[-_]only)?|instant|changeset-pr|preview|dry-run)$/i.test(
        context["inputs.release_mode"] ?? "",
      )
    ) {
      return [];
    }
  }
  const result = [];
  for (const [id, job] of Object.entries(document.jobs ?? {})) {
    const selected = jobs.some((name) =>
      [job.name, id].includes(name.split(" / ")[0]),
    );
    if (jobs.length && !selected) {
      continue;
    }
    if (
      !enabled(job.if, context) ||
      /preflight|preview|dry.run|instant/i.test(id)
    ) {
      continue;
    }
    const eligible = (job.steps ?? []).some((step) => {
      const text = [step.name, step.run, step.uses].join(" ");
      const provider =
        tools[registry]?.test(text) ?? text.toLowerCase().includes(registry);
      return (
        (selected || provider) &&
        uploadStep(text) &&
        enabled(step.if, context) &&
        ![false, "false"].includes(step.with?.push) &&
        !step.with?.["dry-run"]
      );
    });
    if (!eligible && !(job.uses && selected)) {
      continue;
    }
    result.push(job.name ?? id);
  }
  return result;
}

function requireEvidence(ok, message) {
  if (!ok) {
    throw new Error(`Release blocked. ${message}`);
  }
}

// Memory's release.py retries the latest first-parent release for the target.
// A workflow_dispatch can otherwise publish newly queued fragments.
async function savedRelease(options, document, branch, parent, api) {
  const { slug, workflow, name, version, nugetReady } = options;
  if (
    options.registry !== "nuget" ||
    slug.toLowerCase() !== "linksplatform/memory"
  ) {
    return null;
  }
  const cpp = workflow === "deploy-cpp.yml";
  const target = cpp ? "cpp" : "csharp";
  const prepare = document.jobs?.["prepare-release"];
  const publish = document.jobs?.["publish-nuget"];
  const dispatch = document.on?.workflow_dispatch;
  const inputs = dispatch?.inputs ?? {};
  requireEvidence(
    nugetReady === true,
    "Verify both Memory caller policies, the shared NuGet preflight policy and effective NUGET_USER before saved-release recovery.",
  );
  requireEvidence(
    branch === "main" &&
      (cpp || workflow === "csharp.yml") &&
      name === (cpp ? "Platform.Memory.TemplateLibrary" : "Platform.Memory") &&
      /^\d+\.\d+\.\d+$/.test(version) &&
      dispatch !== undefined &&
      Object.keys(inputs).length === (cpp ? 1 : 0) &&
      (!cpp || inputs.publish?.type === "boolean") &&
      prepare?.with?.target === target &&
      prepare.permissions?.["id-token"] === "write" &&
      [
        "./.github/workflows/prepare-release.yml",
        "$/.github/workflows/prepare-release.yml",
      ].includes(prepare.uses) &&
      publish?.steps?.some(
        (s) =>
          [
            "./.github/actions/publish-nuget",
            "$/.github/actions/publish-nuget",
          ].includes(s.uses) &&
          s.with?.["nuget-user"] === "${{ vars.NUGET_USER }}",
      ),
    "Saved release workflow, package or dispatch inputs do not match the reviewed target.",
  );
  const commits = await api(`/commits?sha=${parent}&per_page=100`);
  let sha = parent;
  const prefix = `Memory-Release: ${target}/`;
  for (let depth = 0; sha && depth < 100; depth++) {
    const commit = commits.find((c) => c.sha === sha);
    if (!commit) {
      break;
    }
    const marker = commit.commit.message
      .split("\n")
      .find((line) => line.startsWith(prefix));
    if (marker) {
      requireEvidence(
        marker === prefix + version,
        "Latest saved release differs from the requested version.",
      );
      return cpp ? { inputs: { publish: true } } : {};
    }
    sha = commit.parents?.[0]?.sha;
  }
  throw new Error(
    "Cannot establish the saved release on the current first-parent history.",
  );
}

export async function triggerRelease(options, io) {
  const { slug, workflow, version, authorize, registry, name } = options;
  const { request, parse, probe, sleep } = io;
  requireEvidence(
    /^[\w.-]+\/[\w.-]+$/.test(slug) && /^[\w.-]+\.ya?ml$/.test(workflow),
    "Select a repository and publishing workflow.",
  );
  const base = `/repos/${slug}`;
  const api = (suffix, method = "GET", body) =>
    request(base + suffix, { method, body });
  const branch = (await api("")).default_branch;
  const readHead = async () =>
    (await api(`/commits/${encodeURIComponent(branch)}`)).sha;
  const parent = await readHead();
  requireEvidence(
    /^[0-9a-f]{40}$/.test(parent),
    "Cannot determine the current default branch.",
  );
  const file = `.github/workflows/${workflow}`;
  const source = await api(`/contents/${file}?ref=${parent}`);
  const document = await parse(
    Buffer.from(source.content, "base64").toString("utf8"),
  );
  let event = "workflow_dispatch";
  const saved = await savedRelease(options, document, branch, parent, api);
  let jobs = saved
    ? ["publish-nuget"]
    : releaseJobs(document, branch, event, options);
  let inputs;
  const publish = document.on?.workflow_dispatch?.inputs?.publish;
  if (
    !jobs.length &&
    !saved &&
    registry === "npm" &&
    options.jobs?.length &&
    publish?.type === "boolean" &&
    publish.default === false
  ) {
    const enabledDocument = structuredClone(document);
    enabledDocument.on.workflow_dispatch.inputs.publish.default = true;
    jobs = releaseJobs(enabledDocument, branch, event, options);
    if (jobs.length) {
      inputs = { publish: true };
    }
  }
  if (!jobs.length) {
    event = "push";
    jobs = releaseJobs(document, branch, event, options);
    requireEvidence(
      jobs.length,
      "No validated release job. Check job conditions and required inputs in GitHub Actions → Run workflow.",
    );
    requireEvidence(
      version && authorize === parent,
      `A push to ${branch} is required. Review ${parent} and use setup --recover-release VERSION --allow-release-push ${parent} to authorize one empty commit.`,
    );
  }
  if (authorize) {
    requireEvidence(
      authorize === parent && event === "push",
      "Push authorization does not match this trigger and current head.",
    );
  }
  const workflowPath = `/actions/workflows/${workflow}`;
  const recent = await api(
    `${workflowPath}/runs?branch=${encodeURIComponent(branch)}&per_page=10`,
  );
  requireEvidence(
    !recent.workflow_runs.some(
      (r) =>
        ["push", "workflow_dispatch"].includes(r.event) &&
        r.status !== "completed",
    ),
    "A release is in progress. Wait for it before triggering another.",
  );
  const previous = recent.workflow_runs.find(
    (r) =>
      ["push", "workflow_dispatch"].includes(r.event) && r.head_sha === parent,
  );
  if (registry === "nuget" && previous?.conclusion === "failure") {
    const path = `/actions/runs/${previous.id}${previous.run_attempt ? `/attempts/${previous.run_attempt}` : ""}/jobs`;
    const failedJobs = await (
      io.pages ?? (await import("./github-pages.mjs")).githubPages
    )(api, path);
    requireEvidence(
      failedJobs.length,
      "Prior job evidence unavailable. Inspect this run before retrying.",
    );
    requireEvidence(
      !failedJobs.some((job) =>
        job.steps?.some(
          (step) =>
            step.conclusion === "failure" &&
            /push scope|verifykey|PackageVerify|check-nuget/i.test(step.name),
        ),
      ),
      "PackageVerify blocked publication. Review the workflow and separate the probe from push before retrying. Do not widen or rotate credentials.",
    );
  }
  if (version) {
    const before = await probe();
    requireEvidence(
      before.manifest_version_exists === false ||
        (before.manifest_version_exists === undefined &&
          registry !== "docker-hub" &&
          !before.registry_state_reason &&
          before.exists === false),
      `Cannot establish that ${name}@${version} is unpublished. An existing version cannot verify a new release.`,
    );
  }
  const guard = async () =>
    requireEvidence(
      (await api("")).default_branch === branch &&
        (await readHead()) === parent,
      "Default branch changed. Review the new head.",
    );
  let sha = parent,
    id;
  if (event === "push") {
    const { tree } = await api(`/git/commits/${parent}`);
    requireEvidence(
      /^[a-f0-9]{40}$/.test(tree?.sha),
      "Parent tree unavailable.",
    );
    await guard();
    const commit = await api("/git/commits", "POST", {
      message: `Trigger release of ${name}@${version}`,
      tree: tree.sha,
      parents: [parent],
    });
    requireEvidence(
      commit.tree?.sha === tree.sha &&
        commit.parents?.length === 1 &&
        commit.parents[0].sha === parent &&
        /^[a-f0-9]{40}$/.test(commit.sha),
      "Unexpected commit tree or parent.",
    );
    sha = commit.sha;
    await guard();
    await api(
      `/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`,
      "PATCH",
      { sha, force: false },
    );
  } else {
    await guard();
    let response;
    try {
      response = await api(`${workflowPath}/dispatches`, "POST", {
        ref: branch,
        ...saved,
        ...(inputs ? { inputs } : {}),
        return_run_details: true,
      });
    } catch {
      throw new Error(
        `Lost dispatch acknowledgement for ${workflow} at ${sha}. Inspect Actions and use status --run ID --wait. Do not redispatch.`,
      );
    }
    id = response?.workflow_run_id;
    requireEvidence(
      Number.isSafeInteger(id) && id > 0,
      "Dispatch returned no run ID. Check Actions and use status --run ID --wait. Do not redispatch.",
    );
  }
  let queued = 0,
    runAttempt;
  for (let attempt = 0; attempt < 240; attempt++) {
    if (attempt) {
      await sleep(5000 * 2 ** Math.min(queued, 3));
    }
    if (!id) {
      const runs = (
        await api(`${workflowPath}/runs?event=push&head_sha=${sha}&per_page=2`)
      ).workflow_runs;
      if (!runs.length) {
        continue;
      }
      requireEvidence(runs.length === 1, "Ambiguous push run.");
      id = runs[0].id;
    }
    let run;
    try {
      run = await api(`/actions/runs/${id}`);
    } catch {
      throw new Error(
        `Run ${id} attempt ${runAttempt ?? "unknown"} at ${sha} unavailable. Resume with status --run ${id} --wait. Do not redispatch.`,
      );
    }
    runAttempt ??= run.run_attempt;
    queued = run.status === "queued" ? queued + 1 : 0;
    requireEvidence(
      run.id === id &&
        run.run_attempt === runAttempt &&
        run.head_sha === sha &&
        run.head_branch === branch &&
        run.event === event &&
        run.path === file,
      "Run does not match the trigger, workflow or head.",
    );
    if (!version || saved) {
      return id;
    }
    if (run.status !== "completed") {
      continue;
    }
    requireEvidence(
      run.conclusion === "success",
      `Run ${id} ended with ${run.conclusion}.`,
    );
    const finished = await (
      io.pages ?? (await import("./github-pages.mjs")).githubPages
    )(
      api,
      `/actions/runs/${id}${runAttempt ? `/attempts/${runAttempt}` : ""}/jobs`,
    );
    const passed = finished.filter(
      (job) =>
        job.conclusion === "success" &&
        (!job.steps?.length ||
          job.steps.some(
            (s) => s.conclusion === "success" && uploadStep(s.name),
          )) &&
        jobs.some(
          (j) =>
            job.name === j ||
            job.name.startsWith(`${j} (`) ||
            job.name.startsWith(`${j} / `),
        ),
    );
    requireEvidence(
      passed.length,
      `Run ${id} ran checks without a successful release job.`,
    );
    if (registry === "npm") {
      let uploaded = false;
      for (const job of passed.slice(0, 8)) {
        const log = await io.log(job.id);
        if (
          log
            .split(/\s+/)
            .some(
              (token, i, parts) =>
                token === `${name}@${version}` &&
                ["Published", "+"].includes(parts[i - 1]),
            )
        ) {
          uploaded = true;
        }
      }
      requireEvidence(
        uploaded,
        `Run ${id} did not publish ${name}@${version}.`,
      );
    }
    for (const delay of [0, 1000, 3000, 5000, 10000]) {
      if (delay) {
        await sleep(delay);
      }
      const after = await probe();
      if (after.manifest_version_exists !== true) {
        continue;
      }
      if (
        registry === "npm" &&
        (!after.version_trusted ||
          !after.version_provenance ||
          !/^[a-f0-9]{40}$/.test(after.version_commit) ||
          (options.publisherId &&
            after.version_publisher !== options.publisherId))
      ) {
        continue;
      }
      if (
        ["crates-io", "pypi"].includes(registry) &&
        (!after.trusted || after.latest_version !== version)
      ) {
        continue;
      }
      return id;
    }
    throw new Error(
      `Release blocked. Run ${id} did not establish fresh publication and provenance for ${name}@${version}.`,
    );
  }
  throw new Error(`Release blocked. Timed out waiting for ${id ?? sha}.`);
}
