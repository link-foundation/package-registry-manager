import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ANSI, writeTtyShim, nodeOptionsWithShim } from "./auth-urls.mjs";

const execute = promisify(execFile);
const SLUG = /^[a-z\d_.-]+\/[a-z\d_.-]+$/i;

/** Normalize GitHub HTTPS, SSH, npm shorthand and provenance source URLs. */
export function githubSlug(value) {
  if (typeof value !== "string") {
    return null;
  }
  let text = value
    .trim()
    .replace(/^git\+/, "")
    .replace(/^github:/, "");
  text = text
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/");
  if (text.startsWith("https://github.com/")) {
    text = text
      .slice(19)
      .split(/[?#]/)[0]
      .split("/")
      .slice(0, 2)
      .join("/")
      .split("@")[0];
  }
  text = text.replace(/\.git\/?$/, "");
  return SLUG.test(text) ? text : null;
}

export function repositorySlug(repository) {
  return repository.github_owner && repository.github_repository
    ? `${repository.github_owner}/${repository.github_repository}`
    : null;
}

/** Read only declared repository metadata, preserving all PyPI source URLs. */
export function manifestUrls(contents, manifest) {
  contents = contents.replace(/^\uFEFF/, "");
  if (manifest.endsWith("package.json")) {
    let metadata;
    try {
      metadata = JSON.parse(contents).repository;
    } catch {
      return [];
    }
    return [typeof metadata === "string" ? metadata : metadata?.url].filter(
      Boolean,
    );
  }
  let table = "";
  let inlineUrls = null;
  const urls = [];
  for (const line of contents.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) {
      table = header[1].trim();
    }
    if (
      ["project", "tool.poetry"].includes(table) &&
      /^\s*urls\s*=\s*\{/.test(line)
    ) {
      inlineUrls = line.slice(line.indexOf("{") + 1);
    } else if (inlineUrls !== null) {
      inlineUrls += `\n${line}`;
    }
    if (inlineUrls?.includes("}")) {
      for (const field of inlineUrls
        .slice(0, inlineUrls.indexOf("}"))
        .matchAll(/(?:[\w-]+|"[^"]+"|'[^']+')\s*=\s*(["'])(.*?)\1/g)) {
        urls.push(field[2]);
      }
      inlineUrls = null;
    }
    const field =
      /^\s*([\w-]+|"[^"]+"|'[^']+')\s*=\s*(["'])(.*?)\2\s*(?:#.*)?$/.exec(line);
    if (!field) {
      continue;
    }
    const key = field[1].replaceAll(/["']/g, "").toLowerCase();
    if (
      (table === "package" || table === "tool.poetry") &&
      key === "repository"
    ) {
      urls.push(field[3]);
    }
    if (["project.urls", "tool.poetry.urls"].includes(table)) {
      urls.push(field[3]);
    }
  }
  return urls;
}

/** Findings name the evidence source; provenance is never treated as configuration. */
export function compareRepositories(packageInfo, repository, evidence = {}) {
  const slug = repositorySlug(repository);
  if (!slug) {
    return packageInfo;
  }
  const pairs = [
    [
      "registry",
      githubSlug(
        evidence.registry_repository ?? packageInfo.registry_repository,
      ),
    ],
    ...(evidence.manifest_urls ?? []).map((url) => [
      "manifest",
      githubSlug(url),
    ]),
    ...(evidence.provenance_repositories ?? []).map((url) => [
      "provenance",
      githubSlug(url),
    ]),
    ...(evidence.configured_publishers ?? []).map((publisher) => [
      "trusted publisher",
      publisher.repository,
    ]),
  ];
  const findings = pairs
    .filter(([, old]) => old && old.toLowerCase() !== slug.toLowerCase())
    .map(([source, old]) => ({ source, repository: old }));
  packageInfo.repository_mismatches = [
    ...new Map(
      findings.map((finding) => [
        `${finding.source}:${finding.repository.toLowerCase()}`,
        finding,
      ]),
    ).values(),
  ];
  if (!packageInfo.repository_mismatches.length) {
    delete packageInfo.repository_mismatches;
  }
  delete packageInfo.registry_identity;
  const warnings = (packageInfo.warnings ?? []).filter(
    (warning) => !warning.startsWith("repository mismatch:"),
  );
  for (const finding of packageInfo.repository_mismatches ?? []) {
    if (finding.source === "registry") {
      const [owner, name] = finding.repository.toLowerCase().split("/");
      const foreign =
        owner !== repository.github_owner.toLowerCase() &&
        packageInfo.registry_owners?.length &&
        packageInfo.registry_owners.every(
          (o) =>
            typeof o === "string" &&
            o.toLowerCase() !== repository.github_owner.toLowerCase(),
        );
      packageInfo.registry_identity =
        packageInfo.registry_canonical?.toLowerCase() === slug.toLowerCase()
          ? "verified transfer or rename"
          : foreign && evidence.purpose_differs
            ? "likely unrelated package name collision"
            : packageInfo.registry === "npm"
              ? "unknown identity, possible transfer or name collision"
              : owner === repository.github_owner.toLowerCase() ||
                  name === repository.github_repository.toLowerCase()
                ? "possible transfer or rename"
                : "possible foreign package collision";
      warnings.push(
        `repository mismatch: registry names ${finding.repository}; ${packageInfo.registry_identity}, confirm ownership before publishing from ${slug}${packageInfo.registry === "npm" && !packageInfo.name.startsWith("@") && !packageInfo.registry_identity.startsWith("verified") ? `. Consider @${repository.github_owner.toLowerCase()}/${packageInfo.name} after checking scope ownership and availability` : ""}`,
      );
      continue;
    }
    warnings.push(
      `repository mismatch: ${finding.source} still names ${finding.repository}; repository being set up is ${slug}`,
    );
  }
  if (warnings.length) {
    packageInfo.warnings = warnings;
  } else {
    delete packageInfo.warnings;
  }
  return packageInfo;
}

/** Inspect local metadata even offline; retain URLs only when a fix is needed. */
export async function inspectManifestRepositories(inspection) {
  for (const packageInfo of inspection.packages) {
    if (!["npm", "crates-io", "pypi"].includes(packageInfo.registry)) {
      continue;
    }
    const contents = await readFile(
      path.join(inspection.repository.root, packageInfo.manifest),
      "utf8",
    ).catch(() => null);
    if (contents === null) {
      continue;
    }
    const readme = await readFile(
      path.join(
        inspection.repository.root,
        path.dirname(packageInfo.manifest),
        "README.md",
      ),
      "utf8",
    ).catch(() => "");
    if (
      /^(?:example-(?:sum-)?package-name|my[_-]package)$/i.test(
        packageInfo.name.split("/").at(-1),
      ) ||
      /[-\w]+-ai-driven-development-pipeline-template/i.test(contents) ||
      /^#\s+(?:my-package|[\w-]+-ai-driven-development-pipeline-template)\s*$/im.test(
        readme,
      )
    ) {
      packageInfo.template_manifest = true;
    }
    const urls = manifestUrls(contents, packageInfo.manifest);
    compareRepositories(packageInfo, inspection.repository, {
      ...packageInfo,
      manifest_urls: urls,
    });
    if (
      packageInfo.repository_mismatches?.some(
        (finding) => finding.source === "manifest",
      )
    ) {
      packageInfo.manifest_urls = urls;
    }
  }
  return inspection;
}

/** Run read-only identity queries without opening a browser or exposing auth output. */
export async function identityCommand(program, args, options = {}) {
  const cache = options.probeReads;
  if (cache) {
    const key = JSON.stringify([options.repository, program, args]);
    if (!cache.has(key)) {
      cache.set(
        key,
        identityCommand(program, args, { ...options, probeReads: undefined }),
      );
    }
    const pending = cache.get(key);
    const value = await pending;
    if (value === undefined && cache.get(key) === pending) {
      cache.delete(key);
    }
    return value;
  }
  let preload;
  try {
    if (options.runIdentity) {
      return await options.runIdentity(program, args, options);
    }
    const env = options.env ?? process.env;
    if (program === "npm" && args[0] === "trust" && args[1] === "list") {
      preload = await writeTtyShim(false).catch(() => undefined);
    }
    const { stdout } = await execute(program, args, {
      cwd: options.repository,
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
      env: preload
        ? {
            ...env,
            NODE_OPTIONS: nodeOptionsWithShim(env.NODE_OPTIONS, preload.shim),
          }
        : env,
    });
    return stdout;
  } catch (error) {
    if (
      program === "npm" &&
      args[0] === "trust" &&
      /\b(?:E401|ENEEDAUTH)\b/.test(
        `${error.stderr} ${error.stdout} ${error.code}`,
      )
    ) {
      options.onNpmExpired?.();
    }
    if (options.verbose) {
      console.error(`${program} repository identity lookup unavailable`);
    }
    return undefined;
  } finally {
    if (preload) {
      await rm(preload.directory, { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }
}

export async function npmMismatch(item, repo, evidence, options) {
  const old = githubSlug(item.registry_repository);
  if (
    !old ||
    old.toLowerCase() === repositorySlug(repo)?.toLowerCase() ||
    !repositorySlug(repo)
  ) {
    return;
  }
  item.registry_canonical =
    githubSlug(
      await identityCommand(
        "gh",
        ["api", `repos/${old}`, "--jq", ".full_name"],
        options,
      ),
    ) ?? undefined;
  delete item.trusted_publishing;
  const contents = await readFile(
    path.join(repo.root ?? ".", item.manifest),
    "utf8",
  ).catch(() => "{}");
  const local = JSON.parse(contents).description;
  const remote = evidence.registry_description;
  evidence.purpose_differs =
    typeof local === "string" &&
    !!local.trim() &&
    typeof remote === "string" &&
    !!remote.trim() &&
    local.trim().toLowerCase() !== remote.trim().toLowerCase();
}

/** Resolve redirects through GitHub's canonical full_name before comparison. */
export async function resolveRepository(inspection, options = {}) {
  const slug = repositorySlug(inspection.repository);
  if (!slug) {
    return;
  }
  const output = await identityCommand(
    "gh",
    ["api", `repos/${slug}`, "--jq", ".full_name"],
    options,
  );
  const canonical = githubSlug(output);
  if (canonical) {
    [
      inspection.repository.github_owner,
      inspection.repository.github_repository,
    ] = canonical.split("/");
  }
}

/** Convert npm JSON/human output and crates.io/PyPI settings to public identities. */
export function publisherIdentities(document) {
  if (typeof document === "string") {
    try {
      return publisherIdentities(JSON.parse(document));
    } catch {
      document = document.replaceAll(ANSI, "");
      const blocks = document
        .split(/(?=^\s*type:)/m)
        .filter((block) => /^\s*type:/m.test(block));
      if (blocks.length > 1) {
        return blocks.flatMap(publisherIdentities);
      }
      const values = {};
      for (const line of document.replaceAll(ANSI, "").split(/\r?\n/)) {
        const field =
          /^\s*(id|type|repository|file|environment|permissions|[Ss]tatus|validated|validatedAt|expiresAt|expired):\s*(\S.*)$/.exec(
            line,
          );
        if (field) {
          values[field[1] === "Status" ? "status" : field[1]] =
            field[1] === "permissions"
              ? field[2]
                  .split(",")
                  .map((s) => s.trim())
                  .map((s) =>
                    s === "publish"
                      ? "createPackage"
                      : s === "stage publish"
                        ? "createStagedPackage"
                        : s,
                  )
              : field[2].trim();
        }
      }
      return publisherIdentities(values);
    }
  }
  if (Array.isArray(document)) {
    return document.flatMap(publisherIdentities);
  }
  if (!document || typeof document !== "object") {
    return [];
  }
  if (document.type && document.type !== "github") {
    return [];
  }
  for (const key of ["github_configs", "publishers", "trustedPublishers"]) {
    if (Array.isArray(document[key])) {
      return publisherIdentities(document[key]);
    }
  }
  const repository = githubSlug(
    document.claims?.repository ??
      document.repository ??
      (document.repository_owner && document.repository_name
        ? `${document.repository_owner}/${document.repository_name}`
        : null),
  );
  if (!repository) {
    return [];
  }
  return [
    {
      ...validationFields(document),
      ...(Array.isArray(document.permissions)
        ? {
            permissions: document.permissions.filter(
              (p) => typeof p === "string",
            ),
          }
        : {}),
      ...(document.id !== undefined ? { id: String(document.id) } : {}),
      repository,
      workflow:
        document.claims?.workflow_ref?.file ??
        document.workflow_filename ??
        document.workflow ??
        document.file ??
        null,
      environment: document.claims?.environment ?? document.environment ?? null,
    },
  ];
}

function validationFields(doc) {
  const fields = {};
  for (const key of [
    "status",
    "validated",
    "expired",
    "validatedAt",
    "expiresAt",
  ]) {
    const value = doc[key] ?? doc[key.replace("At", "_at")];
    if (
      typeof value === "boolean" ||
      (typeof value === "string" && /^[a-zA-Z0-9 .:+_-]{1,64}$/.test(value))
    ) {
      fields[key] = value;
    }
  }
  return fields;
}

export function npmValidation(entry) {
  const status = entry.status?.toString().toLowerCase();
  if (
    status === "expired" ||
    String(entry.expired) === "true" ||
    Date.parse(entry.expiresAt) <= Date.now()
  ) {
    return "expired";
  }
  if (status === "pending" || String(entry.validated) === "false") {
    return "pending";
  }
  if (
    ["active", "validated"].includes(status) ||
    String(entry.validated) === "true" ||
    Date.parse(entry.validatedAt) <= Date.now()
  ) {
    return "validated";
  }
  return "unknown";
}

export function publisherMatches(publisher, expected, item) {
  if (item?.registry === "npm" && !npmGrant(publisher, item)) {
    return false;
  }
  return (
    publisher.repository.toLowerCase() ===
      `${expected.organization}/${expected.repository}`.toLowerCase() &&
    publisher.workflow === expected.workflow &&
    (publisher.environment ?? null) === (expected.environment ?? null)
  );
}

const verificationWarning =
  "configured trusted publisher could not be verified; setup must check the repository, workflow and environment in registry settings";

/** Keep detected job details only when they belong to the requested workflow. */
export function applyPublisherTarget(item, options) {
  if (options.workflow && options.workflow !== item.workflow) {
    item.workflow = options.workflow;
    delete item.workflow_jobs;
    delete item.workflow_job_names;
    delete item.workflow_callees;
    delete item.authentication_gate;
    delete item.publishing_policy;
    delete item.publish_operation;
    Object.assign(item, item.workflow_details?.[options.workflow]);
  }
  if (options.publisherEnvironment !== undefined) {
    item.environment = options.publisherEnvironment;
  }
}

function unexpectedGrants(grants, item) {
  return (
    grants.some(
      (grant) => !["createPackage", "createStagedPackage"].includes(grant),
    ) ||
    (item.publish_operation === "stage" && grants.includes("createPackage"))
  );
}

export function npmGrantWarning(publisher, item) {
  const grants = publisher.permissions ?? [];
  if (unexpectedGrants(grants, item)) {
    return `Unexpected npm permissions: ${grants.join(", ")}. Review the stored publisher before continuing.`;
  }
  if (
    !["stage", "direct-and-stage"].includes(item.publish_operation) &&
    grants.includes("createPackage") &&
    grants.includes("createStagedPackage")
  ) {
    return "npm also granted stage publish alongside direct publish. Only direct publish was requested. Review this registry-added capability.";
  }
}

/** Stage and direct uploads have separate npm permissions. */
export function npmGrant(publisher, item) {
  const grants = publisher.permissions ?? [];
  return (
    !unexpectedGrants(grants, item) &&
    (item.publish_operation === "stage" || grants.includes("createPackage")) &&
    (!["stage", "direct-and-stage"].includes(item.publish_operation) ||
      grants.includes("createStagedPackage"))
  );
}

/** Compare current settings independently of the latest release's provenance. */
export function verifyPublisherSettings(item, repository) {
  if (!["npm", "crates-io", "pypi"].includes(item.registry)) {
    return;
  }
  const expected = {
    organization: repository.github_owner,
    repository: repository.github_repository,
    workflow: item.workflow,
    environment: item.environment,
  };
  const matches =
    item.configured_publishers?.filter(
      (p) => expected.workflow && publisherMatches(p, expected),
    ) ?? [];
  const verified = matches.some(
    (p) => item.registry !== "npm" || npmGrant(p, item),
  );
  const unknown =
    item.registry === "npm" && !verified && matches.some((p) => !p.permissions);
  if (unknown) {
    item.publisher_settings_reason =
      "npm grant unknown; check npm trust list --json permissions";
  }
  if (item.warnings) {
    item.warnings = item.warnings.filter(
      (warning) => warning !== verificationWarning,
    );
    if (!item.warnings.length) {
      delete item.warnings;
    }
  }
  if (item.registry === "npm") {
    const granted = matches.filter((p) => npmGrant(p, item));
    item.publisher_validation =
      granted.length === 1 ? npmValidation(granted[0]) : "unknown";
    const warnings = matches
      .map((p) => npmGrantWarning(p, item))
      .filter(Boolean);
    if (warnings.length) {
      item.warnings = [...new Set([...(item.warnings ?? []), ...warnings])];
    }
  }
  if (unknown || !item.configured_publishers) {
    delete item.publisher_settings_verified;
    return;
  }
  item.publisher_settings_verified = verified;
  if (!verified) {
    (item.warnings ??= []).push(verificationWarning);
  }
}

/** Extract source identity from npm SLSA envelopes and PyPI publisher bundles. */
export function provenanceRepositories(document) {
  const urls = [];
  for (const bundle of document?.attestation_bundles ?? []) {
    if (bundle.publisher?.kind === "GitHub") {
      urls.push(bundle.publisher.repository);
    }
  }
  for (const attestation of document?.attestations ?? []) {
    const payload = attestation.bundle?.dsseEnvelope?.payload;
    if (typeof payload !== "string" || payload.length > 2 * 1024 * 1024) {
      continue;
    }
    try {
      const statement = JSON.parse(
        Buffer.from(payload, "base64").toString("utf8"),
      );
      const predicate = statement.predicate;
      urls.push(
        predicate?.invocation?.configSource?.uri,
        predicate?.buildDefinition?.externalParameters?.workflow?.repository,
      );
    } catch {
      /* Malformed provenance leaves source identity unknown. */
    }
  }
  return [...new Set(urls.map(githubSlug).filter(Boolean))];
}
