import { inventory } from "./conan-integrations.mjs";
import { capabilities, providers } from "./provider-accounts.mjs";
import { onboard } from "./provider-browser.mjs";
import { executeAudit } from "./conan-runtime.mjs";
import { remoteRuntime } from "./conan-remote.mjs";

export async function describe(input) {
  const { registries = [], packages, root } = input;
  const result = {};
  if (input.capabilities) {
    result.provider_capabilities = (
      registries.length ? registries : Object.keys(providers)
    ).map((r) => capabilities(r, packages));
  }
  if (!registries.length || registries.includes("conan")) {
    const integrations = await inventory(root, packages);
    if (integrations.length) {
      result.integrations = integrations;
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
  const integrations = await inventory(root, packages);
  if (publish) {
    const publication = await remoteRuntime(
      input,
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
      (!auditProvider || i.provider === auditProvider.toUpperCase()),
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
