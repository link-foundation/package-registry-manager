import { stripVTControlCharacters } from "node:util";
import { traceJobs } from "./conan-evidence.mjs";
import { artifactory, trust } from "./jfrog.mjs";
import { branchReader } from "./branch-health.mjs";

function payload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("invalid-token");
  }
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
  if (
    !Number.isSafeInteger(claims.exp) ||
    claims.exp <= Date.now() / 1000 + 15 ||
    claims.nbf > Date.now() / 1000
  ) {
    throw new Error("expired-token");
  }
  return claims;
}

// GitHub issues the ID token over HTTPS. Access authenticates its signature
// and enforces the mapping. Local checks reject mismatched requests early.
export async function exchange(plan, env = process.env, send = fetch) {
  const { claims } = trust(plan).mapping;
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== claims.repository ||
    env.GITHUB_WORKFLOW_REF !== claims.workflow_ref ||
    env.GITHUB_REF !== claims.ref ||
    env.GITHUB_EVENT_NAME !== claims.event_name ||
    env.GITHUB_JOB !== plan.job ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  ) {
    throw new Error("untrusted-run");
  }
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if (
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".actions.githubusercontent.com") ||
    url.username ||
    url.password
  ) {
    throw new Error("invalid-issuer");
  }
  url.searchParams.set("audience", plan.audience);
  const request = async (endpoint, options) => {
    const response = await send(endpoint, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw new Error("exchange-failed");
    }
    return response.json();
  };
  const { value } = await request(url, {
    headers: { authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  });
  const jwt = payload(value);
  if (
    jwt.iss !== "https://token.actions.githubusercontent.com" ||
    jwt.sha !== env.GITHUB_SHA ||
    Object.entries(claims).some(([k, v]) => jwt[k] !== v)
  ) {
    throw new Error("claim-mismatch");
  }
  const result = await request(`${plan.url}/access/api/v1/oidc/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      subject_token: value,
      provider_name: plan.provider,
    }),
  });
  const access = payload(result.access_token);
  if (
    !access.sub ||
    access.iss === jwt.iss ||
    access.exp > Date.now() / 1000 + 930
  ) {
    throw new Error("invalid-exchange");
  }
  const scope = trust(plan).mapping.token_spec.scope;
  if (access.scp && access.scp !== scope) {
    throw new Error("scope-mismatch");
  }
  return {
    actor: access.sub.split("/").at(-1),
    token: result.access_token,
    group: access.scp === scope ? plan.group : undefined,
  };
}

export function uploadIdentity(row, remote, variables = {}) {
  const endpoint = artifactory(remote.url);
  const resolve = (value) =>
    value?.startsWith("vars.") ? variables[value.slice(5)] : value;
  if (row.uploads.length !== 1) {
    return "unknown";
  }
  const upload = row.uploads[0];
  const auth = upload.auth;
  if (
    upload.remote !== remote.name ||
    resolve(upload.url) !== remote.url ||
    !auth
  ) {
    return "unknown";
  }
  if (auth.mode === "token") {
    return "token";
  }
  const oidc = auth.exchange;
  return endpoint &&
    oidc?.permission &&
    resolve(oidc.provider) &&
    resolve(oidc.audience) &&
    resolve(oidc.tenant) === endpoint.url
    ? "oidc"
    : "unknown";
}

export async function activeUploads(github, slug, workflows, parse) {
  const reader = branchReader(github, slug);
  const base = `/repos/${slug}`;
  const branch = (await reader.read(base)).default_branch;
  const tip = (
    await reader.read(`${base}/commits/${encodeURIComponent(branch)}`)
  ).sha;
  const read = async (file) =>
    Buffer.from(
      (await reader.read(`${base}/contents/${file}?ref=${tip}`)).content,
      "base64",
    ).toString();
  const rows = [];
  for (const workflow of new Set(workflows)) {
    if (!/^[\w.-]+\.ya?ml$/.test(workflow)) {
      return [];
    }
    const active = await reader.read(`${base}/actions/workflows/${workflow}`);
    if (
      active.state !== "active" ||
      active.path !== `.github/workflows/${workflow}`
    ) {
      return [];
    }
    const doc = parse(await read(active.path));
    const jobs = (await traceJobs(doc, workflow, read)).filter(
      (r) => r.uploads.length,
    );
    if (!jobs.length) {
      return [];
    }
    const events =
      typeof doc.on === "string"
        ? [doc.on]
        : Array.isArray(doc.on)
          ? doc.on
          : Object.keys(doc.on ?? {});
    if (
      !events.length ||
      events.some((e) => !["push", "workflow_dispatch", "schedule"].includes(e))
    ) {
      return [];
    }
    for (const job of jobs) {
      rows.push({
        ...job,
        tip,
        branch,
        label: doc.jobs[job.job].name ?? job.job,
        steps: doc.jobs[job.job].steps,
      });
    }
  }
  return rows;
}

export function successfulStep(job, step) {
  return (
    !!step?.name &&
    !step["continue-on-error"] &&
    job?.steps?.filter((s) => s.name === step.name).length === 1 &&
    job.steps.some((s) => s.name === step.name && s.conclusion === "success")
  );
}

// Conan prints the full reference before sending the binary. Require the
// matching nested completion record as well. A dry run has no transfer.
function uploaded(log, remote) {
  const pending = new Set(),
    complete = new Set();
  let tree;
  for (const raw of stripVTControlCharacters(log).split(/\r?\n/)) {
    const line = raw.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "").trimEnd();
    const start = /: Uploading package '([^']+)' \(/.exec(line);
    if (start) {
      pending.add(start[1]);
    }
    if (/^-+ Upload summary -+$/.test(line)) {
      tree = [];
      continue;
    }
    if (!tree || !line) {
      continue;
    }
    const text = line.trimStart();
    const depth = (line.length - text.length) / 2;
    if (
      !Number.isInteger(depth) ||
      depth > tree.length ||
      depth > 7 ||
      (!depth && text !== remote)
    ) {
      tree = undefined;
      continue;
    }
    tree.length = depth;
    tree.push(text);
    if (
      depth !== 7 ||
      tree[2] !== "revisions" ||
      tree[4] !== "packages" ||
      tree[6] !== "revisions"
    ) {
      continue;
    }
    const recipe =
      /^([a-f0-9]+) \((?:Uploaded|Skipped, already in server)\)$/.exec(tree[3]);
    const binary = /^([a-f0-9]+) \(Uploaded\)$/.exec(text);
    if (recipe && binary) {
      const ref = `${tree[1]}#${recipe[1]}:${tree[5]}#${binary[1]}`;
      if (pending.has(ref)) {
        complete.add(ref);
      }
    }
  }
  return complete;
}

export async function publicationProof(github, slug, row, targets) {
  const reader = branchReader(github, slug);
  const run = (await reader.history(row.branch)).find(
    (r) =>
      !(
        String(r.id) === process.env.GITHUB_RUN_ID && r.status === "in_progress"
      ) &&
      r.head_branch === row.branch &&
      r.path === `.github/workflows/${row.workflow}` &&
      ["push", "workflow_dispatch", "schedule"].includes(r.event),
  );
  if (!run || run.head_sha !== row.tip || run.conclusion !== "success") {
    return;
  }
  const jobs = (await reader.jobs(run)).filter((j) => j.name === row.label);
  const job = jobs[0],
    upload = row.uploads[0];
  if (
    jobs.length !== 1 ||
    job.conclusion !== "success" ||
    !successfulStep(job, row.steps[upload.step]) ||
    !successfulStep(job, row.steps[upload.auth.exchange.step])
  ) {
    return;
  }
  const log = await reader.log(job.id);
  const revisions = uploaded(log, upload.remote);
  if (!targets.length || !targets.every((t) => revisions.has(t.pattern))) {
    return;
  }
  return { run: run.id, job: job.id, sha: row.tip };
}
