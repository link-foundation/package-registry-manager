import {
  discoverTenant,
  api,
  readPlan,
  reconcileTrust,
  trust,
} from "./jfrog.mjs";
import { inventory } from "./conan-integrations.mjs";
import { capabilities, providers } from "./provider-accounts.mjs";
import { onboard } from "./provider-browser.mjs";
import { executeAudit } from "./conan-runtime.mjs";
import { remoteRuntime } from "./conan-remote.mjs";

// An enabled workflow at the default branch is distinct from local intent
// and from the publisher configured on the registry.
async function compareCI(input, services, load) {
  const { slug, packages } = input;
  const { rest } = await services();
  const { parse } = await load("yaml");
  const repo = `/repos/${slug}`;
  const settings = await rest.request(repo);
  const workflows = new Map();
  async function read(name) {
    const workflow = await rest.request(`${repo}/actions/workflows/${name}`);
    if (
      workflow.state !== "active" ||
      workflow.path !== `.github/workflows/${name}`
    ) {
      return false;
    }
    const doc = await rest.request(
      `${repo}/contents/${workflow.path}?ref=${encodeURIComponent(settings.default_branch)}`,
    );
    return parse(Buffer.from(doc.content, "base64").toString("utf8"));
  }
  for (const pkg of packages) {
    const [, authority, , , method] = providers[pkg.registry];
    if (
      authority === "tag" &&
      typeof settings.permissions?.push === "boolean"
    ) {
      pkg.publish_permission = settings.permissions.push;
    }
    const name = pkg.workflow;
    if (!/^[\w.-]+\.ya?ml$/.test(name)) {
      continue;
    }
    if (!workflows.has(name)) {
      workflows.set(
        name,
        read(name).catch((error) => (error.status === 404 ? false : null)),
      );
    }
    const doc = await workflows.get(name);
    if (doc === null) {
      continue;
    }
    const jobs = pkg.workflow_jobs ?? [];
    const selected = jobs.map((id) => doc?.jobs?.[id]);
    if (!doc || !doc.jobs || selected.some((job) => !job)) {
      pkg.ci_verified = false;
      continue;
    }
    if (!jobs.length) {
      continue;
    }
    const permission =
      method === "oidc"
        ? "id-token"
        : pkg.registry === "ghcr"
          ? "packages"
          : null;
    pkg.ci_verified = selected.every((job) => {
      const access = job.permissions ?? doc.permissions;
      const environment = job.environment?.name ?? job.environment;
      return (
        (!pkg.environment || pkg.environment === environment) &&
        (!permission ||
          access === "write-all" ||
          access?.[permission] === "write")
      );
    });
  }
}

export async function describe(input, services, load) {
  const { registries = [], packages, root } = input;
  if (input.tenantOnly) {
    return discoverTenant();
  }
  if (input.discoverTenant) {
    input.tenant = await discoverTenant();
  }
  const result = {};
  if (input.capabilities) {
    if (input.slug && packages.length) {
      try {
        await compareCI(input, services, load);
      } catch {
        /* Missing credentials or inaccessible settings remain unknown. */
      }
    }
    result.provider_capabilities = (
      registries.length ? registries : Object.keys(providers)
    ).map((r) => capabilities(r, packages));
  }
  {
    const integrations = await inventory(root, packages, input);
    if (integrations.length) {
      result.integrations = integrations.filter(
        (i) =>
          i.kind === "jfrog" ||
          !registries.length ||
          registries.includes("conan"),
      );
      const conan = result.provider_capabilities?.find(
        (c) => c.registry === "conan",
      );
      if (
        conan &&
        !packages.some(
          (pkg) => pkg.registry === "conan" && pkg.publishable !== false,
        )
      ) {
        conan.steps.discovery.status = "verified";
        for (const name of [
          "namespace",
          "permissions",
          "release",
          "publication",
          "recovery",
        ]) {
          conan.steps[name].status = "not-applicable";
        }
      }
    }
  }
  return result;
}

export async function providerSetup(input, services, load) {
  const {
    registry,
    execute,
    onboarding,
    auditProvider,
    publish,
    packages,
    root,
  } = input;
  const report = { registry, packages: packages.length };
  if (input.jfrog) {
    const plan = await readPlan(root, input.slug);
    if (!plan) {
      return { ...report, ok: false, reason: "operator-plan-required" };
    }
    const desired = trust(plan);
    if (input.offline) {
      return {
        ...report,
        ok: true,
        desired,
        status: "offline",
        actual: "unknown",
      };
    }
    const token = execute
      ? process.env.PRM_JFROG_ADMIN_TOKEN
      : process.env.PRM_JFROG_READ_TOKEN;
    if (!token || (execute && process.env.GITHUB_ACTIONS)) {
      return {
        ...report,
        ok: false,
        desired,
        reason: execute
          ? "separate-administrator-required"
          : "read-token-required",
      };
    }
    return {
      ...report,
      ...(await reconcileTrust(
        input,
        await services(),
        await load("yaml"),
        plan,
        api(plan.url, { token }),
      )),
    };
  }
  if (onboarding) {
    const tag = providers[registry][1] === "tag";
    const account = tag
      ? { status: "not-applicable" }
      : execute
        ? await onboard(
            input,
            registry === "ghcr" ? await services() : undefined,
            input.noBrowser ? null : await load("browser-commander"),
          )
        : { status: "planned" };
    return {
      ...report,
      account,
      provider_capabilities: [capabilities(registry, packages, account)],
      ok: account.status !== "blocked",
    };
  }
  const integrations = await inventory(root, packages, input);
  if (publish) {
    const publication = await remoteRuntime(
      {
        ...input,
        uploads: integrations.find((i) => i.kind === "conan")?.upload_jobs,
      },
      execute && input.slug ? await services() : undefined,
      load,
    );
    return {
      ...report,
      integrations,
      publication,
      ok: ["planned", "verified"].includes(publication.status),
    };
  }
  const audits = integrations.filter(
    (i) =>
      i.kind === "conan-audit" &&
      (!auditProvider ||
        i.provider === auditProvider.toUpperCase().replaceAll("-", "_")),
  );
  if (!execute) {
    return {
      ...report,
      integrations,
      ok: !!integrations.length && (!auditProvider || !!audits.length),
    };
  }
  if (audits.length !== 1) {
    return {
      ...report,
      integrations,
      ok: false,
      reason: "select-audit-provider",
    };
  }
  const audit = await executeAudit(input, audits[0], await services(), load);
  return {
    ...report,
    audit,
    ok: ["clean", "completed", "findings"].includes(audit.status),
  };
}
