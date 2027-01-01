import { prerequisites } from "./npm-release-checks.mjs";
import { parse } from "yaml";

// Bind each observed step to its declaring job. A successful login elsewhere
// (especially an authentication-only dispatch) says nothing about an upload.
export function consumers(item, workflows) {
  if (!item.authentication_gate && item.registry !== "npm") {
    return;
  }
  const file = workflows.find((w) => w.name === item.workflow);
  if (!file) {
    return;
  }
  let jobs, permissions;
  try {
    ({ jobs, permissions } = parse(file.contents, { maxAliasCount: 50 }));
  } catch {
    return;
  }
  if (item.registry === "npm" && jobs) {
    const required = prerequisites(jobs, item.workflow_jobs);
    if (required.length) {
      item.release_prerequisites = required;
    }
  }
  const entries = [];
  for (const [id, job] of Object.entries(jobs ?? {})) {
    if (!Array.isArray(job?.steps) || job.if === false) {
      continue;
    }
    const env = job.environment?.name ?? job.environment ?? null;
    const steps = job.steps.filter((s) => s && s.if !== false);
    const legacy = steps.some((s) =>
      /secrets\.NUGET_API_KEY\b/.test(JSON.stringify(s)),
    );
    const auth = steps.find((s) =>
      item.registry === "npm"
        ? (s.env?.NPM_PACKAGE ?? job.env?.NPM_PACKAGE) === item.name &&
          /(?:verify-npm-trust\.mjs|release-preflight\.mjs npm)\b/.test(s.run)
        : item.registry === "nuget"
          ? /^NuGet\/login@/i.test(s.uses)
          : item.registry === "crates-io" &&
            /\/crates-io-auth-action@/.test(s.uses),
    );
    if (!auth && !(legacy && item.registry === "nuget")) {
      continue;
    }
    const upload = item.workflow_jobs?.includes(id) && item.registry !== "npm";
    const grant = job.permissions ?? permissions;
    const login = String(auth?.if ?? "")
      .replace(/\s/g, "")
      .replaceAll('"', "'");
    const gate = item.authentication_gate;
    if (gate && ["crates-io", "nuget"].includes(item.registry)) {
      const source = JSON.stringify({ ...job, steps });
      for (const secret of item.token_secrets ?? []) {
        if (source.includes(`secrets.${secret}`)) {
          (item.token_fallbacks ??= []).push({
            workflow: file.name,
            job: id,
            environment: env,
            secret,
            unresolved: String(env).includes("${{"),
            policy: "Credential selection depends on the login gate",
            availability: "unknown",
            selected_method: "unknown",
            gated: true,
          });
        }
      }
    }
    entries.push({
      workflow: file.name,
      job: id,
      name: job.name ?? id,
      environment: env,
      role: upload ? "upload" : "authentication-only",
      step: auth?.name ?? (auth?.uses ? `Run ${auth.uses}` : null),
      ...(auth?.uses
        ? { id_token: grant === "write-all" || grant?.["id-token"] === "write" }
        : {}),
      step_gate: Boolean(
        gate &&
        login.includes(
          `vars.${gate.variable}${gate.value === "true" ? "=='true'" : "!=''"}`,
        ),
      ),
      excludes_pr: /github\.event_name\s*!=\s*['"]pull_request/.test(auth?.if),
      legacy_key: legacy,
      blocking_auth: Boolean(auth?.uses && auth["continue-on-error"] !== true),
    });
  }
  if (entries.length) {
    item.authentication_consumers = entries;
    const denied = entries.filter((e) => e.id_token === false);
    if (denied.length) {
      (item.warnings ??= []).push(
        `Missing id-token: write in ${denied.map((e) => e.job).join(", ")}`,
      );
    }
    const fatal = entries.filter((e) => e.blocking_auth);
    if (fatal.length) {
      (item.warnings ??= []).push(
        `OIDC failure blocks ${fatal
          .map((e) => e.job)
          .join(
            ", ",
          )}. A token selected while the variable is off cannot recover a failed login. Verify credential availability separately.`,
      );
      if (
        item.publishing_policy === "variable-gated-oidc-with-token-fallback"
      ) {
        item.publishing_policy = "variable-gated-oidc-or-token";
      }
    }
  }
}

export function guidance(
  item,
  environment = item.environment,
  workflow = item.workflow,
) {
  const gate = item.authentication_gate ?? {
    variable: "the upload variable",
    value: "enabled",
  };
  const mismatch = (item.authentication_consumers ?? [])
    .filter(
      (c) =>
        c.workflow !== workflow ||
        c.environment !== (environment ?? null) ||
        String(c.environment).includes("${{"),
    )
    .map((c) => c.job);
  const align = mismatch.length
    ? `Incompatible claims in ${mismatch.join(", ")}. Do not enable a repository-wide gate or broaden trust. Align these jobs with the publisher on a permitted protected branch, keeping pull requests outside the protected environment. An environment-only step gate is a partial migration. `
    : "";
  return `${align}Register or confirm ${workflow} for ${environment ?? "no environment"}. Do not dispatch a release to test authentication. Check publisher and variable readback. After claims match, set or verify ${gate.variable} is ${gate.value} in the upload scope. Keep fallback credentials until a real OIDC release succeeds and all legacy references are removed.`;
}

export function observations(item, release) {
  const evidence = [];
  for (const c of item.authentication_consumers ?? []) {
    if (
      c.workflow !== release?.workflow ||
      !c.step ||
      (item.registry === "npm" && c.environment !== (item.environment ?? null))
    ) {
      continue;
    }
    const job = release.jobs?.find((j) => j.name === c.name);
    const login = job?.steps?.find((s) => s.name === c.step);
    if (
      !login ||
      !["success", "failure", "skipped"].includes(login.conclusion)
    ) {
      continue;
    }
    const published =
      c.role === "upload" &&
      job.steps.some(
        (s) =>
          /^Publish to (?:Crates\.io|NuGet)\b/i.test(s.name) &&
          s.conclusion === "success",
      );
    evidence.push({
      job: c.job,
      job_id: job.id,
      version: release.version ?? null,
      head_sha: release.run?.head_sha,
      at: login.completed_at ?? job.completed_at ?? release.run?.updated_at,
      exchange: login.conclusion,
      upload: published
        ? login.conclusion === "success"
          ? "after-exchange"
          : login.conclusion === "skipped"
            ? "token-fallback"
            : "unknown"
        : "unconfirmed",
    });
  }
  return evidence;
}
