import { resolveDockerImage } from "./containers.mjs";
import { checkGate, exclusion } from "./readiness.mjs";
import { readWorkflows } from "./workflows.mjs";
import { npmSettings } from "./npm-settings.mjs";
import {
  distributionState,
  normalizedNugetVersion,
  versionEvidence,
} from "./publication-state.mjs";
import { delay, getJson, mapRegistryPackages } from "./request-policy.mjs";
import {
  applyPublisherTarget,
  compareRepositories,
  npmMismatch,
  identityCommand,
  inspectManifestRepositories,
  provenanceRepositories,
  publisherIdentities,
  verifyPublisherSettings,
  resolveRepository,
  repositorySlug,
} from "./repository-identity.mjs";

export { getJson, USER_AGENT } from "./request-policy.mjs";

const ENDPOINTS = {
  "maven-central": [
    "PACKAGE_REGISTRY_MANAGER_MAVEN_API",
    "https://repo.maven.apache.org/maven2",
  ],
  "go-modules": [
    "PACKAGE_REGISTRY_MANAGER_GO_PROXY",
    "https://proxy.golang.org",
  ],
  packagist: [
    "PACKAGE_REGISTRY_MANAGER_PACKAGIST_API",
    "https://repo.packagist.org",
  ],
  npm: ["PACKAGE_REGISTRY_MANAGER_NPM_REGISTRY", "https://registry.npmjs.org"],
  "crates-io": [
    "PACKAGE_REGISTRY_MANAGER_CRATES_IO_API",
    "https://crates.io/api/v1",
  ],
  pypi: ["PACKAGE_REGISTRY_MANAGER_PYPI_API", "https://pypi.org"],
  "docker-hub": [
    "PACKAGE_REGISTRY_MANAGER_DOCKER_HUB_API",
    "https://hub.docker.com/v2",
  ],
  nuget: [
    "PACKAGE_REGISTRY_MANAGER_NUGET_API",
    "https://api.nuget.org/v3-flatcontainer",
  ],
  rubygems: [
    "PACKAGE_REGISTRY_MANAGER_RUBYGEMS_API",
    "https://rubygems.org/api/v1",
  ],
  jsr: ["PACKAGE_REGISTRY_MANAGER_JSR_API", "https://jsr.io"],
};

/** Returns the registry API base URL, honoring test overrides. */
export function registryEndpoint(registry, env = process.env) {
  const [variable, fallback] = ENDPOINTS[registry];
  return trimTrailingSlashes(env[variable] || fallback);
}

// A loop instead of /\/+$/, which backtracks quadratically on long runs of "/".
function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

/** Returns the public URL that answers whether a package exists. */
export function registryStateUrl(packageInfo, env = process.env) {
  const { registry, name } = packageInfo;
  if (!ENDPOINTS[registry]) {
    return null;
  }
  const base = registryEndpoint(registry, env);
  switch (registry) {
    case "maven-central":
      return `${base}/${name.replaceAll(".", "/").replace(":", "/")}/maven-metadata.xml`;
    case "go-modules":
      return `${base}/${name.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`)}/@v/list`;
    case "packagist":
      return `${base}/p2/${name.split("/").map(encodeURIComponent).join("/")}.json`;
    case "npm":
      return `${base}/${npmName(name)}/latest`;
    case "crates-io":
      return `${base}/crates/${encodeURIComponent(name)}`;
    case "pypi":
      return `${base}/pypi/${encodeURIComponent(name)}/json`;
    case "nuget":
      return `${base}/${encodeURIComponent(name.toLowerCase())}/index.json`;
    case "rubygems":
      return `${base}/gems/${encodeURIComponent(name)}.json`;
    case "jsr":
      return `${base}/${name
        .split("/")
        .map((part) =>
          part.startsWith("@")
            ? `@${encodeURIComponent(part.slice(1))}`
            : encodeURIComponent(part),
        )
        .join("/")}/meta.json`;
    default: {
      const [namespace, repository] = name.split("/");
      return `${base}/namespaces/${encodeURIComponent(namespace)}/repositories/${encodeURIComponent(repository)}`;
    }
  }
}

/** Encodes an npm package name for a registry document URL. */
export function npmName(name) {
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : name;
}

/**
 * Looks up whether each publishable package already exists and whether its
 * latest release was published through trusted publishing. Unknown state is
 * left unset so plans keep every conditional step.
 */
export async function probeRegistryState(inspection, options = {}) {
  options = { probeReads: new Map(), ...options };
  const probed = structuredClone(inspection);
  let npmAccount, checkout;
  const approvals = new Map();
  const reader = options.readNpmPublishers;
  if (reader) {
    options.readNpmPublishers = (item, repo) => {
      if (!approvals.has(item.name)) {
        approvals.set(item.name, reader(item, repo));
      }
      return approvals.get(item.name);
    };
  }
  for (const pkg of probed.packages) {
    for (const key of [
      "exists_on_registry",
      "trusted_publishing",
      "registry_http_status",
      "latest_version",
      "manifest_version_exists",
      "version_evidence_url",
      "registry_evidence_url",
      "version_state",
      "registry_state_reason",
      "tagged_release_exists",
      "registry_owners",
      "registry_account",
      "publisher_receipt",
      "registry_repository",
      "publisher_settings_reason",
      "configured_publishers",
      "publisher_settings_verified",
      "provenance_repositories",
      "registry_identity",
      "registry_canonical",
      "repository_mismatches",
      "stable_tag",
    ]) {
      delete pkg[key];
    }
  }
  if (!options.noRelease) {
    await resolveRepository(probed, options);
  }
  options.slug = repositorySlug(probed.repository);
  await inspectManifestRepositories(probed);
  await mapRegistryPackages(probed.packages, probe);
  return probed;
  async function probe(packageInfo) {
    await resolveDockerImage(packageInfo, options);
    if (!packageInfo.publishable) {
      return;
    }
    try {
      if (
        options.statusOnly &&
        options.containerTag &&
        ["docker-hub", "ghcr"].includes(packageInfo.registry)
      ) {
        packageInfo.version = options.containerTag;
        packageInfo.version_source = "--container-tag";
      }
      const state = await probePackage(packageInfo, {
        ...options,
        onError: (error) =>
          options.onError?.({
            ...error,
            manifest: packageInfo.manifest,
            package: packageInfo.name,
          }),
      });
      if (state.exists !== undefined) {
        packageInfo.exists_on_registry = state.exists;
      }
      if (state.trusted !== undefined) {
        packageInfo.trusted_publishing = state.trusted;
      }
      delete packageInfo.manifest_version_exists;
      delete packageInfo.version_state;
      for (const key of [
        "registry_http_status",
        "latest_version",
        "manifest_version_exists",
        "version_evidence_url",
        "registry_evidence_url",
        "version_state",
        "registry_state_reason",
        "tagged_release_exists",
        "registry_owners",
        "registry_repository",
        "publisher_settings_reason",
      ]) {
        if (state[key] !== undefined) {
          packageInfo[key] = state[key];
        }
      }
      // A previous authenticated read cannot stand in for this probe.
      delete packageInfo.configured_publishers;
      delete packageInfo.publisher_settings_verified;
      const evidence = { ...packageInfo, ...state };
      if (packageInfo.registry === "npm") {
        await npmMismatch(packageInfo, probed.repository, evidence, options);
      }
      if (state.configured_publishers !== undefined) {
        packageInfo.configured_publishers = state.configured_publishers;
      }
      if (state.provenance_repositories?.length) {
        packageInfo.provenance_repositories = state.provenance_repositories;
      }
      compareRepositories(packageInfo, probed.repository, evidence);
      const reviewOnly =
        options.statusOnly &&
        exclusion(packageInfo) &&
        !(
          packageInfo.workflow &&
          packageInfo.identity_conflicts?.length &&
          !packageInfo.repository_mismatches?.length
        );
      if (
        packageInfo.registry === "npm" &&
        state.exists &&
        !packageInfo.registry_identity &&
        !reviewOnly
      ) {
        if (state.registry_owners?.length) {
          npmAccount ??= identityCommand("npm", ["whoami", "--browser=false"], {
            ...options,
            repository: inspection.repository.root,
          });
          const account = await npmAccount;
          if (account) {
            packageInfo.registry_account = account.trim();
          }
        }
        const args = ["trust", "list", packageInfo.name, "--browser=false"];
        const context = {
          ...options,
          repository: inspection.repository.root,
        };
        let output = options.hasNpmSession?.()
          ? undefined
          : await identityCommand("npm", [...args, "--json"], context);
        if (typeof output === "string" && !output.trim()) {
          output = await identityCommand("npm", args, context);
        }
        const parsed = await npmSettings(
          packageInfo,
          probed.repository,
          output,
          options,
        );
        if (parsed) {
          evidence.configured_publishers = parsed;
          packageInfo.configured_publishers = parsed;
        } else if (!options.readNpmPublishers) {
          packageInfo.publisher_settings_reason ??=
            "live npm settings unavailable";
        } else if (options.readNpmPublishers) {
          packageInfo.publisher_settings_reason =
            "npm settings unavailable; check npm login and approve the browser request";
        }
      }
      if (options.statusOnly) {
        applyPublisherTarget(packageInfo, options);
      }
      if (
        !reviewOnly &&
        options.readWebPublishers &&
        (packageInfo.registry === "nuget" ||
          (packageInfo.registry === "pypi" && state.exists))
      ) {
        Object.assign(
          packageInfo,
          await options.readWebPublishers(packageInfo, probed.repository),
        );
      }
      if (
        !packageInfo.workflow &&
        packageInfo.configured_publishers?.length &&
        inspection.repository.root
      ) {
        checkout ??= readWorkflows(inspection.repository.root);
        const files = await checkout;
        const names = new Set(
          packageInfo.configured_publishers
            .filter(
              (p) =>
                p.repository.toLowerCase() ===
                  repositorySlug(probed.repository)?.toLowerCase() &&
                files.some((f) => f.name === p.workflow) &&
                (!packageInfo.workflow_candidates ||
                  packageInfo.workflow_candidates.includes(p.workflow)),
            )
            .map((p) => p.workflow),
        );
        if (names.size === 1) {
          applyPublisherTarget(packageInfo, { workflow: [...names][0] });
          packageInfo.workflow_source = "registry setting matched checkout";
          packageInfo.warnings = packageInfo.warnings?.filter(
            (w) =>
              !w.startsWith("no workflow publishes") &&
              !w.startsWith("several workflows publish"),
          );
        } else if (!names.size) {
          packageInfo.publisher_settings_reason =
            "configured workflow does not match the checkout";
        }
      }
      if (packageInfo.registry === "pypi") {
        evidence.configured_publishers = packageInfo.configured_publishers;
      }
      compareRepositories(packageInfo, probed.repository, evidence);
      if (options.statusOnly && !options.noRelease && !reviewOnly) {
        await checkGate(packageInfo, probed.repository, options);
      }
      if (
        state.exists &&
        ["npm", "crates-io", "pypi"].includes(packageInfo.registry)
      ) {
        applyPublisherTarget(packageInfo, options);
      }
      verifyPublisherSettings(packageInfo, probed.repository);
    } catch (error) {
      if (!options.onError) {
        throw error;
      }
      options.onError({
        stage: "registry",
        manifest: packageInfo.manifest,
        package: packageInfo.name,
        message: error.message,
      });
    }
  }
}

/**
 * Probes one package; returns `{ exists, trusted, version }` with unknown
 * fields unset.
 */
export async function probePackage(packageInfo, options = {}) {
  const env = options.env ?? process.env;
  const url = registryStateUrl(packageInfo, env);
  if (!url) {
    if (packageInfo.registry === "ghcr" && options.statusOnly) {
      const [owner, ...parts] = packageInfo.name
        .replace(/^ghcr\.io\//, "")
        .split("/");
      if (/^[\w.-]+$/.test(owner) && parts.length) {
        for (const scope of ["orgs", "users"]) {
          const api = `${scope}/${owner}/packages/container/${encodeURIComponent(parts.join("/"))}/versions`;
          const tags = await identityCommand(
            "gh",
            [
              "api",
              api,
              "--paginate",
              "--jq",
              ".[] | .metadata.container.tags[]",
            ],
            options,
          );
          if (
            typeof tags === "string" &&
            tags.trim() &&
            tags
              .trim()
              .split("\n")
              .every((tag) => /^[\w][\w.-]{0,127}$/.test(tag))
          ) {
            return {
              exists: true,
              registry_evidence_url: `https://api.github.com/${api}`,
              ...(packageInfo.version
                ? {
                    manifest_version_exists: tags
                      .trim()
                      .split("\n")
                      .includes(packageInfo.version),
                  }
                : {
                    registry_state_reason:
                      "specify an image tag to check GHCR visibility",
                  }),
            };
          }
        }
      }
      return {
        registry_state_reason:
          "GHCR versions unavailable; check the image owner and read:packages access",
      };
    }
    if (
      packageInfo.registry === "swiftpm" &&
      packageInfo.version &&
      options.statusOnly
    ) {
      const slug = packageInfo.distribution_repository ?? options.slug;
      if (
        slug &&
        (packageInfo.manifest === "Package.swift" ||
          packageInfo.distribution_repository)
      ) {
        const tag = packageInfo.version.replace(/^v/, "");
        const api = `repos/${slug}/git/ref/tags/${encodeURIComponent(tag)}`;
        const ref = await identityCommand(
          "gh",
          ["api", api, "--jq", ".ref"],
          options,
        );
        if (ref?.trim() === `refs/tags/${tag}`) {
          return {
            exists: true,
            manifest_version_exists: true,
            version_evidence_url: `https://api.github.com/${api}`,
          };
        }
        return {
          registry_state_reason: `SwiftPM tag unavailable; check ${slug} tag ${tag}`,
        };
      }
    }
    return {
      registry_state_reason:
        "public registry lookup is unsupported; publication is unverified",
    };
  }
  if (["maven-central", "go-modules"].includes(packageInfo.registry)) {
    return distributionState(
      packageInfo,
      options,
      registryEndpoint(packageInfo.registry, env),
    );
  }
  let httpStatus;
  let document = await getJson(url, {
    ...options,
    onError: (error) => {
      httpStatus = error.http_status;
      options.onError?.(error);
    },
  });
  if (document === undefined) {
    return {
      ...(httpStatus ? { registry_http_status: httpStatus } : {}),
      ...(packageInfo.version &&
      ["nuget", "packagist"].includes(packageInfo.registry)
        ? {
            version_state: "manifest-version-unknown",
            version_evidence_url: url,
          }
        : {}),
    };
  }
  let exactUrl;
  if (
    document === null &&
    packageInfo.registry === "npm" &&
    packageInfo.version
  ) {
    exactUrl = `${url.slice(0, -"latest".length)}${encodeURIComponent(packageInfo.version)}`;
    document = await getJson(exactUrl, options);
    if (
      document !== null &&
      document !== undefined &&
      document.version !== packageInfo.version
    ) {
      return {
        version_state: "manifest-version-unknown",
        registry_state_reason: "invalid exact npm metadata",
        version_evidence_url: exactUrl,
      };
    }
  }
  if (document === undefined) {
    return {
      version_state: "manifest-version-unknown",
      registry_state_reason:
        "exact-version lookup failed; name presence is unknown",
    };
  }
  if (document === null) {
    return packageInfo.registry === "docker-hub"
      ? { exists: false }
      : {
          exists: false,
          trusted: false,
          ...(exactUrl && {
            manifest_version_exists: false,
            version_state: "manifest-version-absent",
            version_evidence_url: exactUrl,
          }),
        };
  }
  if (
    packageInfo.registry === "packagist" &&
    (!Array.isArray(document.packages?.[packageInfo.name]) ||
      document.packages[packageInfo.name].some(
        (v) => typeof v?.version !== "string" || !v.version.trim(),
      ))
  ) {
    return {
      ...(packageInfo.version
        ? { version_state: "manifest-version-unknown" }
        : {}),
      registry_state_reason: "invalid Packagist metadata",
      registry_evidence_url: url,
    };
  }
  if (
    packageInfo.registry === "nuget" &&
    (!Array.isArray(document.versions) ||
      document.versions.some(
        (version) =>
          typeof version !== "string" ||
          normalizedNugetVersion(version) === undefined,
      ))
  ) {
    return {
      ...(packageInfo.version
        ? { version_state: "manifest-version-unknown" }
        : {}),
      registry_state_reason: "invalid NuGet metadata",
      registry_evidence_url: url,
    };
  }
  if (!validDocument(packageInfo, document)) {
    return {
      registry_state_reason: `invalid ${packageInfo.registry} metadata`,
      registry_evidence_url: url,
      version_state: "manifest-version-unknown",
    };
  }
  if (packageInfo.registry === "npm" && document.version === "0.0.0-stage") {
    if (process.env.PRM_NPM_STAGE === packageInfo.name) {
      return {
        version_state: "stage-placeholder",
        registry_state_reason:
          "Public placeholder only. Verify pending review with authenticated npm stage list.",
        registry_evidence_url: url,
      };
    }
    if (packageInfo.version && packageInfo.version !== "0.0.0-stage") {
      const exact = `${url.slice(0, -"latest".length)}${encodeURIComponent(packageInfo.version)}`;
      for (const ms of [0, 500, 1500]) {
        if (ms) {
          await (options.sleep ?? delay)(ms);
        }
        const found = await getJson(exact, {
          ...options,
          probeReads: undefined,
        });
        if (
          found?.name === packageInfo.name &&
          found.version === packageInfo.version &&
          /^sha512-[A-Za-z0-9+/]{86}==$/.test(found.dist?.integrity ?? "")
        ) {
          exactUrl = exact;
          document = found;
          break;
        }
        if (found === undefined) {
          break;
        }
        (options.log ?? console.error)(
          `npm is processing ${packageInfo.name}@${packageInfo.version}. Waiting for public integrity metadata.`,
        );
      }
    }
    if (!exactUrl) {
      return {
        version_state: "processing",
        registry_state_reason:
          "npm is processing the first release; wait for the public version before publishing again",
        registry_evidence_url: url,
      };
    }
  }
  const audit = await versionEvidence(
    packageInfo,
    document,
    url,
    options,
    exactUrl ? async () => document : getJson,
  );
  if (exactUrl) {
    delete audit.latest_version;
  }
  switch (packageInfo.registry) {
    case "npm": {
      const attestations = document.dist?.attestations?.url;
      const provenance = attestations
        ? await getJson(attestations, options)
        : undefined;
      const sources = provenanceRepositories(provenance);
      return {
        ...audit,
        exists: true,
        trusted: Boolean(document._npmUser?.trustedPublisher),
        ...(options.requireIntegrity
          ? {
              integrity_valid:
                document.name === packageInfo.name &&
                /^sha512-[A-Za-z0-9+/]{86}==$/.test(
                  document.dist?.integrity ?? "",
                ),
            }
          : {}),
        version: document.version,
        ...(sources.length ? { provenance_repositories: sources } : {}),
      };
    }
    case "crates-io": {
      const latest =
        (document.versions ?? []).find(
          (item) => item.num === document.crate?.max_version,
        ) ?? document.versions?.[0];
      const authenticated =
        options.statusOnly && exclusion(packageInfo)
          ? undefined
          : await options.readCratesPublishers?.(packageInfo.name);
      const settings = options.cratesPublisherSettings
        ? await getJson(
            `${registryEndpoint("crates-io", env)}/trusted_publishing/github_configs?crate=${encodeURIComponent(packageInfo.name)}`,
            options,
          )
        : undefined;
      let configured;
      if (
        Array.isArray(settings?.github_configs) &&
        !settings.meta?.next_page
      ) {
        const { parseCrateSettings } = await import("./crates-api.mjs");
        try {
          configured = parseCrateSettings(
            settings.github_configs,
            packageInfo.name,
          );
        } catch {
          configured = undefined;
        }
      }
      return {
        ...(Array.isArray(authenticated)
          ? { configured_publishers: authenticated }
          : {
              publisher_settings_reason:
                authenticated?.reason ??
                "publisher settings require an authenticated crates.io session; public provenance is independent",
            }),
        ...audit,
        exists: true,
        trusted: Boolean(latest?.trustpub_data),
        provenance_repositories: publisherIdentities(latest?.trustpub_data).map(
          (publisher) => publisher.repository,
        ),
        ...(configured && !Array.isArray(authenticated)
          ? { configured_publishers: configured }
          : {}),
      };
    }
    case "pypi": {
      const provenance = await pypiProvenance(document, options);
      return {
        ...audit,
        exists: true,
        ...(provenance !== undefined
          ? { trusted: Boolean(provenance) }
          : {
              publisher_settings_reason:
                "PyPI provenance incomplete or unavailable",
            }),
        provenance_repositories: provenanceRepositories(provenance),
      };
    }
    case "nuget":
      return { ...audit, exists: document.versions.length > 0 };
    case "packagist": {
      const versions = document.packages?.[packageInfo.name];
      if (!Array.isArray(versions)) {
        return {
          registry_state_reason: "invalid Packagist metadata",
          registry_evidence_url: url,
        };
      }
      return { ...audit, exists: versions.length > 0 };
    }
    default:
      return { ...audit, exists: true };
  }
}

async function pypiProvenance(document, options) {
  const files = [
    ...new Set(
      (document.urls ?? []).map((row) => row?.filename).filter(Boolean),
    ),
  ];
  const base = registryEndpoint("pypi", options.env ?? process.env);
  let unknown = files.length === 0 || files.length > 8;
  for (const file of files.slice(0, 8)) {
    const url = [
      base,
      "integrity",
      ...[document.info.name, document.info.version, file].map(
        encodeURIComponent,
      ),
      "provenance",
    ].join("/");
    const doc = await getJson(url, options);
    if (doc === null) {
      continue;
    }
    const bundles = doc?.attestation_bundles;
    if (
      Array.isArray(bundles) &&
      bundles.some(
        (bundle) =>
          bundle?.publisher?.kind === "GitHub" &&
          /^[\w.-]+\/[\w.-]+$/.test(bundle.publisher.repository) &&
          typeof bundle.publisher.workflow === "string" &&
          bundle.publisher.workflow,
      )
    ) {
      return doc;
    }
    unknown = true;
  }
  return unknown ? undefined : false;
}

function validDocument({ registry, name }, doc) {
  const text = (value) => typeof value === "string" && !!value.trim();
  const record = (value) =>
    value && typeof value === "object" && !Array.isArray(value);
  const matches = (value) => value === undefined || value === name;
  switch (registry) {
    case "npm":
    case "rubygems":
      return doc.name === name && text(doc.version);
    case "crates-io":
      return (
        (doc.crate?.name === name || doc.crate?.id === name) &&
        matches(doc.crate?.name) &&
        matches(doc.crate?.id) &&
        Array.isArray(doc.versions) &&
        doc.versions.every((v) => text(v?.num) && matches(v.crate))
      );
    case "docker-hub":
      return (
        text(doc.name) &&
        [doc.name, `${doc.namespace}/${doc.name}`].includes(name)
      );
    case "pypi": {
      const normalized = (value) =>
        String(value)
          .toLowerCase()
          .replace(/[-_.]+/g, "-");
      return (
        normalized(doc.info?.name) === normalized(name) &&
        text(doc.info?.version) &&
        record(doc.releases) &&
        (doc.urls === undefined || Array.isArray(doc.urls))
      );
    }
    case "jsr":
      return (
        record(doc.versions) &&
        (doc.name === name || `@${doc.scope}/${doc.name}` === name)
      );
    default:
      return true;
  }
}

// Public placeholders alone never prove a review is pending.
export function pendingStage(items, item, actor, shasum) {
  if (!Array.isArray(items)) {
    throw new Error("Cannot verify authenticated npm stage list");
  }
  if (!items.length) {
    return false;
  }
  const [row] = items;
  if (
    items.length !== 1 ||
    !item.version ||
    row?.packageName !== item.name ||
    row.version !== item.version ||
    !actor ||
    row.actor !== actor ||
    (row.actorType !== undefined && row.actorType !== "user") ||
    !shasum ||
    row.shasum !== shasum
  ) {
    throw new Error(
      "Conflicting npm stage. Inspect the authenticated stage list before continuing.",
    );
  }
  if (row.status === "validating") {
    return "validating";
  }
  if (
    ["rejected", "failed", "validation-failed", "validation_failed"].includes(
      row.status,
    )
  ) {
    throw new Error(
      "npm rejected stage validation. Inspect the authenticated stage list before continuing.",
    );
  }
  if (
    typeof row.status !== "string" ||
    !/^(?:staged|pending(?:[-_]review)?)$/i.test(row.status)
  ) {
    throw new Error(
      "Conflicting npm stage status. Inspect the authenticated stage list.",
    );
  }
  return true;
}
