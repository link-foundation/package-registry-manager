import { homedir } from "node:os";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { invoke } from "./conan-runtime.mjs";
import { chooseAccount } from "./provider-accounts.mjs";
import { traceJobs } from "./conan-evidence.mjs";

const key = (s) => typeof s === "string" && /^[a-z0-9][\w.-]{0,127}$/i.test(s);
export function tenant(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/" &&
      !/^(?:.*\.)?conan\.io$/i.test(url.hostname)
    ) {
      return url.origin;
    }
  } catch {
    /* No implicit endpoint. */
  }
}
export function artifactory(value) {
  const match = /^(https:\/\/[^/]+)\/artifactory\/api\/conan\/([^/]+)\/?$/.exec(
    value,
  );
  if (match && key(match[2]) && tenant(match[1])) {
    return { url: tenant(match[1]), repository: match[2] };
  }
}

export async function profiles() {
  try {
    const file = path.join(
      process.env.JFROG_CLI_HOME_DIR || path.join(homedir(), ".jfrog"),
      "jfrog-cli.conf.v6",
    );
    const config = JSON.parse(await readFile(file, "utf8"));
    return config.servers.flatMap((s) => {
      const url = tenant(
        s.url ?? s.artifactoryUrl?.replace(/\/artifactory\/?$/, ""),
      );
      if (!url || !key(s.serverId) || s.insecureTls) {
        return [];
      }
      return [
        {
          url,
          id: s.serverId,
          user: s.user,
          project: key(s.project) ? s.project : undefined,
        },
      ];
    });
  } catch {
    return [];
  }
}
export async function selectServer(choice, url, servers = undefined) {
  const list = (servers ?? (await profiles())).filter(
    (s) => !url || s.url === url,
  );
  const pick = chooseAccount(
    list.map((s) => s.id),
    choice,
  );
  if (pick.status) {
    return pick;
  }
  return list.find((s) => s.id === pick.account);
}

export function api(url, { token, actor, password, server } = {}) {
  if (!tenant(url) || tenant(url) !== url) {
    throw new Error("invalid-tenant");
  }
  return async (route, method = "GET", body) => {
    if (!/^\/(?:artifactory|access)\//.test(route) || route.includes("..")) {
      throw new Error("invalid-route");
    }
    if (
      server &&
      server.url === url &&
      method === "GET" &&
      route.startsWith("/artifactory/")
    ) {
      const out = await invoke(
        "jf",
        ["rt", "curl", `--server-id=${server.id}`, "-fsS", route.slice(12)],
        {
          env: process.env.JFROG_CLI_HOME_DIR
            ? { JFROG_CLI_HOME_DIR: process.env.JFROG_CLI_HOME_DIR }
            : {},
        },
      );
      return JSON.parse(out);
    }
    if (!token && !(actor && password)) {
      throw new Error("identity-required");
    }
    const authorization = token
      ? `Bearer ${token}`
      : `Basic ${Buffer.from(`${actor}:${password}`).toString("base64")}`;
    const response = await fetch(url + route, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { authorization, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (response.status === 404 && method === "GET") {
      return null;
    }
    if (!response.ok) {
      throw new Error("metadata-unavailable");
    }
    return method === "GET" ? response.json() : true;
  };
}

const unknown = "write-permission-unknown";
export async function permission(read, repository, actor, target) {
  if (!actor || !key(repository)) {
    return unknown;
  }
  try {
    const config = async (id) => read(`/artifactory/api/repositories/${id}`);
    let repo = await config(repository);
    let id = repository;
    if (repo?.rclass === "virtual") {
      id = repo.defaultDeploymentRepo;
      if (!key(id) || !repo.repositories?.includes(id)) {
        return "missing-deployment-target";
      }
      repo = await config(id);
    }
    if (
      !["local", "federated"].includes(repo?.rclass) ||
      repo.packageType?.toLowerCase() !== "conan" ||
      repo.key !== id
    ) {
      return unknown;
    }
    // A user may lack permission to inspect group membership or a new path.
    // An absent grant or inaccessible metadata cannot prove a denial.
    const user = await read(
      `/artifactory/api/security/users/${encodeURIComponent(actor)}`,
    ).catch(() => null);
    const groups =
      user?.name === actor && Array.isArray(user.groups) ? user.groups : null;
    const { ref, revision, id: packageId, prev } = target;
    const base = `_/${ref}/_/${revision}`;
    const files = [
      "export/conanfile.py",
      "export/conanmanifest.txt",
      "export/conan_export.tgz",
      "export_source/conan_sources.tgz",
      ...["conaninfo.txt", "conanmanifest.txt", "conan_package.tgz"].map(
        (f) => `package/${packageId}/${prev}/${f}`,
      ),
    ];
    for (const file of files) {
      const data = await read(
        `/artifactory/api/storage/${id}/${base}/${file}?permissions`,
      );
      const principals = data?.principals;
      if (!principals) {
        return unknown;
      }
      const rights = [
        principals.users?.[actor],
        ...(groups ?? []).map((g) => principals.groups?.[g]),
      ]
        .flat()
        .filter(Boolean);
      if (rights.includes("w") || rights.includes("deploy")) {
        continue;
      }
      if (groups && principals.groups && rights.includes("r")) {
        return "read-only";
      }
      return unknown;
    }
    return "verified";
  } catch {
    return unknown;
  }
}

export async function readPlan(root, slug) {
  const file = process.env.PRM_JFROG_PLAN;
  if (!file) {
    return;
  }
  const resolved = await realpath(file);
  const rel = path.relative(await realpath(root), resolved);
  if (
    !path.isAbsolute(file) ||
    !(rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))
  ) {
    throw new Error("operator-plan-required");
  }
  const plan = JSON.parse(await readFile(resolved, "utf8"));
  if (
    !slug ||
    plan.repository !== slug ||
    !tenant(plan.url) ||
    plan.url !== tenant(process.env.JF_URL)
  ) {
    throw new Error("tenant-or-repository-mismatch");
  }
  return plan;
}

export function trust(plan) {
  const {
    url,
    provider,
    project,
    audience,
    repository,
    ref,
    event,
    workflow,
    job,
    role,
    group,
    mapping,
    environment,
  } = plan;
  if (
    !tenant(url) ||
    url !== tenant(url) ||
    !/^[a-z][a-z0-9-]+$/.test(provider) ||
    !key(provider) ||
    !key(project) ||
    !key(mapping) ||
    !key(group) ||
    /^(?:admins?|readers|users|everyone|anonymous)$/i.test(group) ||
    !key(job) ||
    !key(audience) ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository) ||
    !/^refs\/heads\/[\w./-]+$/.test(ref) ||
    ref.includes("..") ||
    !["push", "workflow_dispatch", "schedule"].includes(event) ||
    !/^[\w.-]+\.ya?ml$/.test(workflow) ||
    !["read", "deploy", "audit"].includes(role) ||
    (environment && !key(environment)) ||
    !group.endsWith(`-${role}`)
  ) {
    throw new Error("unsafe-binding");
  }
  const claims = {
    repository,
    ref,
    event_name: event,
    workflow_ref: `${repository}/.github/workflows/${workflow}@${ref}`,
    aud: audience,
    ...(environment ? { environment } : {}),
  };
  return {
    provider: {
      name: provider,
      provider_type: "GitHub",
      issuer_url: "https://token.actions.githubusercontent.com",
      audience,
      organization: repository.split("/")[0],
      enable_permissive_configuration: false,
    },
    mapping: {
      name: mapping,
      provider_name: provider,
      priority: 1,
      claims,
      token_spec: {
        scope: `applied-permissions/groups:"${group}"`,
        audience: "jfrt@*",
        expires_in: 900,
      },
    },
  };
}

function resources(plan) {
  const base = "/access/api/v1/oidc";
  const result = [];
  const { provider, mapping } = trust(plan);
  const repos = plan.repositories ?? [];
  const ids = new Set();
  for (const {
    key: id,
    rclass,
    url,
    repositories,
    defaultDeploymentRepo,
  } of repos) {
    if (
      !key(id) ||
      ids.has(id) ||
      !["remote", "local", "virtual"].includes(rclass)
    ) {
      throw new Error("invalid-repository");
    }
    const desired = {
      key: id,
      rclass,
      packageType: "conan",
      projectKey: plan.project,
    };
    if (rclass === "remote") {
      if (!/^https:\/\/[\w.-]+(?:\/[\w./-]+)?$/.test(url)) {
        throw new Error("invalid-proxy");
      }
      Object.assign(desired, { url, bypassHeadRequests: false });
    }
    if (rclass === "virtual") {
      if (
        !Array.isArray(repositories) ||
        !repositories.every((r) => ids.has(r)) ||
        !repositories.includes(defaultDeploymentRepo) ||
        !repos.some(
          (r) => r.key === defaultDeploymentRepo && r.rclass === "local",
        )
      ) {
        throw new Error("invalid-virtual");
      }
      Object.assign(desired, { repositories, defaultDeploymentRepo });
    }
    ids.add(id);
    result.push({ route: `/artifactory/api/repositories/${id}`, desired });
  }
  result.push({
    route: `${base}/${provider.name}`,
    post: base,
    desired: provider,
  });
  const route = `${base}/${provider.name}/identity_mappings`;
  result.push({
    route: `${route}/${mapping.name}`,
    post: route,
    desired: mapping,
  });
  return result;
}

function matches(actual, desired) {
  return Object.entries(desired).every(([k, v]) =>
    isDeepStrictEqual(actual?.[k], v),
  );
}
export async function syncResources(plan, request, execute = false) {
  const rows = [];
  for (const resource of resources(plan)) {
    const { route, desired, post } = resource;
    let actual = await request(route);
    let state =
      actual === null
        ? "missing"
        : matches(actual, desired)
          ? "aligned"
          : "drift";
    // Never widen, retarget or replace an existing mapping, proxy or repository.
    if (execute && state === "missing") {
      if ((await request(route)) !== null) {
        throw new Error("changed-during-review");
      }
      await request(post ?? route, post ? "POST" : "PUT", desired);
      actual = await request(route);
      state = matches(actual, desired) ? "created" : "unverified";
    }
    const fields = Object.keys(desired);
    rows.push({
      route,
      desired,
      actual:
        actual &&
        Object.fromEntries(
          fields.map((k) => [
            k,
            isDeepStrictEqual(actual[k], desired[k])
              ? desired[k]
              : "different-or-unknown",
          ]),
        ),
      state,
    });
    if (execute && !["aligned", "created"].includes(state)) {
      break;
    }
  }
  return rows;
}

// Modify one explicitly selected job. All other job permissions and steps survive.
export async function workflowPlan(plan, source, yaml, read) {
  trust(plan);
  const doc = yaml.parseDocument(source);
  if (doc.errors.length) {
    throw new Error("invalid-workflow");
  }
  const data = doc.toJS();
  const job = data.jobs?.[plan.job];
  const events =
    typeof data.on === "string"
      ? [data.on]
      : Array.isArray(data.on)
        ? data.on
        : Object.keys(data.on ?? {});
  if (
    !job ||
    !events.includes(plan.event) ||
    events.some(
      (e) => !["push", "workflow_dispatch", "schedule"].includes(e),
    ) ||
    !Array.isArray(job.steps) ||
    job.if === false ||
    (job.environment?.name ?? job.environment) !== plan.environment
  ) {
    throw new Error("untrusted-workflow");
  }
  const access = job.permissions ?? data.permissions ?? { contents: "read" };
  if (
    typeof access !== "object" ||
    data.permissions?.["id-token"] === "write" ||
    data.permissions === "write-all"
  ) {
    throw new Error("review-permissions");
  }
  const rows = await traceJobs(data, plan.workflow, read);
  const current = rows.find((r) => r.job === plan.job);
  const legacy = rows
    .map((r) => ({ job: r.job, names: [...new Set(r.legacy)] }))
    .filter((r) => r.names.length);
  const exchange = current?.exchanges[0];
  if (
    exchange &&
    (current.exchanges.length !== 1 ||
      exchange.provider !== plan.provider ||
      exchange.audience !== plan.audience ||
      exchange.tenant !== plan.url ||
      !exchange.id)
  ) {
    throw new Error("exchange-drift");
  }
  const id = exchange?.id ?? "prm_jfrog";
  const at = job.steps.findIndex((step) => step.id === plan.step);
  if (
    !key(plan.step) ||
    at < 0 ||
    job.steps[at].if === false ||
    job.steps[at].uses ||
    exchange?.step >= at
  ) {
    throw new Error("select-runtime-step");
  }
  if (
    !exchange &&
    job.steps.some(
      (s) => s.id === id || /^jfrog\/setup-jfrog-cli@/i.test(s.uses),
    )
  ) {
    throw new Error("ambiguous-exchange");
  }
  const prefix = ["jobs", plan.job];
  const env = { ...job.steps[at].env };
  const output = (name) => `\${{ steps.${id}.outputs.${name} }}`;
  if (plan.role === "audit") {
    if (
      !key(plan.auditProvider) ||
      plan.auditProvider.toLowerCase() === "conancenter" ||
      !current?.audits.some(
        (a) => a.step === at && a.selected === plan.auditProvider,
      )
    ) {
      throw new Error("private-provider-required");
    }
    env[
      `CONAN_AUDIT_PROVIDER_TOKEN_${plan.auditProvider.toUpperCase().replaceAll("-", "_")}`
    ] = output("oidc-token");
  } else if (plan.registry === "conan") {
    if (!key(plan.remote)) {
      throw new Error("missing-remote");
    }
    env.CONAN_LOGIN_USERNAME = output("oidc-user");
    env.CONAN_PASSWORD = output("oidc-token");
    env.CONAN_REMOTE_URL = `${plan.url}/artifactory/api/conan/${plan.remote}`;
  } else {
    env.JF_ACCESS_TOKEN = output("oidc-token");
    env.JF_URL = plan.url;
  }
  doc.setIn([...prefix, "permissions"], { ...access, "id-token": "write" });
  doc.setIn([...prefix, "steps", at, "env"], env);
  if (!exchange) {
    if (!/^[a-f0-9]{40}$/.test(plan.action)) {
      throw new Error("pin-action");
    }
    doc.getIn([...prefix, "steps"]).items.splice(
      at,
      0,
      doc.createNode({
        id,
        name: "Exchange GitHub identity with JFrog",
        uses: `jfrog/setup-jfrog-cli@${plan.action}`,
        env: { JF_URL: plan.url },
        with: {
          "oidc-provider-name": plan.provider,
          "oidc-audience": plan.audience,
          "disable-auto-build-publish": "true",
        },
      }),
    );
  }
  const updated = doc.toJS();
  const changed = !isDeepStrictEqual(data, updated);
  const next = (await traceJobs(updated, plan.workflow, read)).find(
    (r) => r.job === plan.job,
  );
  if (
    plan.registry === "conan" &&
    plan.role === "deploy" &&
    (!next?.uploads.length ||
      next.uploads.some(
        (u) => u.auth?.mode !== "oidc" || u.url !== env.CONAN_REMOTE_URL,
      ))
  ) {
    throw new Error("review-upload-command");
  }
  return {
    changed,
    source: changed ? doc.toString() : source,
    legacy,
    actual: exchange ?? null,
    desired: {
      job: plan.job,
      provider: plan.provider,
      audience: plan.audience,
      tenant: plan.url,
      permission: true,
    },
  };
}

export async function reconcileTrust(input, github, yaml, plan, request) {
  if (
    !plan ||
    plan.repository !== input.slug ||
    plan.registry !== input.registry
  ) {
    return { ok: false, reason: "operator-plan-required" };
  }
  const { slug, execute } = input;
  trust(plan);
  const base = `/repos/${slug}`;
  const branch = plan.ref.slice(11);
  const head = async () =>
    (await github.rest.request(`${base}/commits/${encodeURIComponent(branch)}`))
      .sha;
  const sha = await head();
  const file = `.github/workflows/${plan.workflow}`;
  const contents = (name) =>
    github.rest.request(`${base}/contents/${name}?ref=${sha}`);
  const original = await contents(file);
  const { source, ...workflow } = await workflowPlan(
    plan,
    Buffer.from(original.content, "base64").toString("utf8"),
    yaml,
    async (name) =>
      Buffer.from((await contents(name)).content, "base64").toString("utf8"),
  );
  const report = {
    workflow,
    project: plan.project,
    role: plan.role,
    resources: await syncResources(plan, request),
  };
  if (report.resources.some((r) => r.state === "drift")) {
    return { ...report, ok: false, reason: "review-drift" };
  }
  if (!execute) {
    return { ...report, ok: true, status: "planned" };
  }
  if (
    (await head()) !== sha ||
    (sha !== plan.reviewedSha &&
      (workflow.changed || report.resources.some((r) => r.state !== "aligned")))
  ) {
    return { ...report, ok: false, reason: "review-current-revision" };
  }
  report.resources = await syncResources(plan, request, true);
  if (
    report.resources.some((r) => !["aligned", "created"].includes(r.state)) ||
    (await head()) !== sha
  ) {
    return { ...report, ok: false, reason: "verification-required" };
  }
  if (workflow.changed) {
    const res = await github.rest.request(`${base}/contents/${file}`, {
      method: "PUT",
      body: {
        branch,
        sha: original.sha,
        message: "Bind the selected job to JFrog OIDC",
        content: Buffer.from(source).toString("base64"),
      },
    });
    const active = await github.rest.request(
      `${base}/contents/${file}?ref=${res.commit.sha}`,
    );
    if (Buffer.from(active.content, "base64").toString("utf8") !== source) {
      return { ...report, ok: false, reason: "workflow-unverified" };
    }
  }
  return {
    ...report,
    ok: true,
    status: "configured",
    trusted_run: "unverified",
  };
}
