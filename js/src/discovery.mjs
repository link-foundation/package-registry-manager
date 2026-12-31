import { consumers } from "./activation.mjs";
import { auditNuget } from "./nuget-preflight.mjs";
import { gitOrigin } from "./git-origin.mjs";
import { reviewPath } from "./readiness.mjs";
import { credentialRequirements } from "./credential-requirements.mjs";
import { discoverTenant } from "./jfrog.mjs";
import { inventory } from "./conan-integrations.mjs";
import { auditConfig, applyAuditConfig } from "./audit-config.mjs";
import { cppDistribution } from "./cpp-distribution.mjs";
import { gradleDistribution } from "./gradle-distribution.mjs";
import { markSharedTags, swiftDistribution } from "./swift-distribution.mjs";
import { markIdentityConflicts } from "./identity-conflicts.mjs";
import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";

import { CONTAINER_FILES, containerPackages } from "./containers.mjs";
import {
  packageWorkflows,
  auditWrappers,
  npmCoverage,
} from "./package-coverage.mjs";
import { REGISTRIES } from "./model.mjs";
import { inspectManifestRepositories } from "./repository-identity.mjs";
import {
  RELEASE_EVIDENCE,
  TRUSTED_REGISTRIES,
  detectPublisher,
  tokenSecretWarning,
  tokenSecrets,
} from "./publishers.mjs";
import {
  ignoreReason,
  ignoredBy,
  readIgnoreList,
  referencedByWorkflow,
  testDirectory,
  testDirectoryReason,
} from "./skips.mjs";
import { pagesWorkflow } from "./pages.mjs";
import { workflowEvidence, swiftWorkflows } from "./workflow-evidence.mjs";
import { readWorkflows } from "./workflows.mjs";

const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".package-registry-manager",
  ".venv",
  "node_modules",
  "target",
  "vendor",
]);

const MANIFEST_NAMES = new Set([
  "CMakeLists.txt",
  "conanfile.py",
  "vcpkg.json",
  "package.json",
  "Cargo.toml",
  "pyproject.toml",
  "setup.py",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "composer.json",
  "jsr.json",
  "deno.json",
  "Package.swift",
]);

/**
 * Finds the packages a repository publishes. Manifests in test and example
 * directories, or matched by the ignore list, are left out; `includeSkipped`
 * lists them under `skipped`.
 */
export async function inspectRepository(repository, options = {}) {
  const root = await realpath(repository);
  const manifests = [];
  const dockerfiles = [];
  await collectManifests(root, manifests, dockerfiles);
  manifests.sort();
  const preferredManifests = manifests.filter(
    (manifest) =>
      path.basename(manifest) !== "setup.py" ||
      !manifests.includes(path.join(path.dirname(manifest), "pyproject.toml")),
  );
  const workflows = await workflowEvidence(root, await readWorkflows(root));
  const ignore = await readIgnoreList(root);
  const config = await auditConfig(root);
  const skipped = [];
  const skip = (manifest, reason) => {
    skipped.push({ manifest, reason });
    return false;
  };
  const ignored = (manifest) => {
    const pattern = ignoredBy(ignore, manifest);
    return pattern !== null && !skip(manifest, ignoreReason(pattern));
  };
  // Test and example manifests stay only when a workflow publishes them.
  const kept = (manifest, publishable) => {
    const directory = testDirectory(manifest);
    return (
      directory === null ||
      config.publish?.includes(manifest) ||
      (!["docs", "experiments", "case-studies", "dev/log"].includes(
        directory,
      ) &&
        publishable &&
        referencedByWorkflow(workflows, manifest)) ||
      skip(manifest, testDirectoryReason(directory))
    );
  };
  const parsed = await Promise.all(
    preferredManifests
      .map((manifest) => [manifest, relativePath(root, manifest)])
      .filter(([, manifest]) => !ignored(manifest))
      .map(async ([manifestPath, manifest]) => {
        try {
          return await parseManifest(manifestPath, manifest, root, config);
        } catch (error) {
          if (testDirectory(manifest) === null) {
            if (!options.onError) {
              throw error;
            }
            options.onError({
              stage: "manifest",
              manifest,
              message: error.message,
            });
            return null;
          }
          return { manifest, publishable: false, invalid: true };
        }
      }),
  );
  applyAuditConfig(parsed, config, workflows);
  const { warning, ...coordinates } = await githubCoordinates(
    root,
    preferredManifests.filter((manifest) => {
      const relative = relativePath(root, manifest);
      return ignoredBy(ignore, relative) === null && !testDirectory(relative);
    }),
  );
  const publishers = new Map();
  for (const registry of TRUSTED_REGISTRIES) {
    publishers.set(registry, await detectPublisher(root, workflows, registry));
  }
  // Generated names share source metadata, but are independent registry identities.
  for (const item of [...parsed].filter(Boolean)) {
    if (item.registry !== "npm") {
      continue;
    }
    const data = JSON.parse(await readManifest(path.join(root, item.manifest)));
    const aliases = data.publishAliases ?? [];
    if (
      !Array.isArray(aliases) ||
      aliases.some(
        (name) =>
          typeof name !== "string" ||
          !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name),
      ) ||
      new Set([item.name, ...aliases]).size !== aliases.length + 1
    ) {
      throw new Error(
        `${item.manifest}: publishAliases must contain distinct valid npm names`,
      );
    }
    const generator =
      Object.values(data.scripts ?? {}).flatMap((command) =>
        [
          ...String(command).matchAll(
            /(?:^|\s)(?:node|bun)\s+(?:\.\/)?([^\s]+prepare[^\s]*\.mjs)/g,
          ),
        ].map((match) => match[1]),
      )[0] ?? null;
    if (aliases.length) {
      item.generated_artifact = {
        source_manifest: item.manifest,
        source_name: item.name,
        generator,
        names: [item.name, ...aliases],
      };
    }
    for (const name of aliases) {
      parsed.push({
        ...item,
        name,
        generated_alias: {
          source_manifest: item.manifest,
          source_name: item.name,
          generator,
          names: [item.name, ...aliases],
        },
      });
    }
  }
  applyAuditConfig(parsed, config, workflows);
  const extensions = new Set();
  // Extension packages can publish to both marketplaces independently.
  for (const item of [...parsed].filter(Boolean)) {
    if (item.registry !== "npm") {
      continue;
    }
    const data = JSON.parse(await readManifest(path.join(root, item.manifest)));
    if (data.publisher && data.engines?.vscode) {
      extensions.add(item.manifest);
      for (const registry of ["vscode-marketplace", "open-vsx"]) {
        const publisher = await detectPublisher(root, workflows, registry);
        if (publisher.workflow) {
          publishers.set(registry, publisher);
          parsed.push({
            ...item,
            registry,
            name: `${data.publisher}.${item.name}`,
          });
        }
      }
    }
  }
  for (const registry of SCOPED_REGISTRIES) {
    publishers.set(registry, await detectPublisher(root, workflows, registry));
  }
  canonicalComposer(parsed);
  markSharedTags(parsed);
  const containerFiles = dockerfiles
    .map((item) => relativePath(root, item))
    .filter((item) => !ignored(item) && kept(item, true));
  const counts = new Map();
  for (const item of parsed.filter(Boolean)) {
    if (!testDirectory(item.manifest) && item.publishable) {
      counts.set(item.registry, (counts.get(item.registry) ?? 0) + 1);
    }
  }
  const chrome = await detectPublisher(root, workflows, "chrome-web-store");
  const chromePackages = chrome.workflow
    ? [
        withPublisher(
          packageInfo(
            "chrome-web-store",
            coordinates.github_repository ?? "chrome-extension",
            null,
            `.github/workflows/${chrome.workflow}`,
          ),
          workflows,
          new Map([["chrome-web-store", chrome]]),
        ),
      ]
    : [];
  const npm = await npmCoverage(root, workflows, parsed);
  const packages = (
    await Promise.all(
      parsed
        .filter(Boolean)
        .filter((item) =>
          item.discovery_skip
            ? skip(item.manifest, item.discovery_skip)
            : kept(item.manifest, item.publishable),
        )
        .map(async (item) => {
          const matchDirectories =
            (counts.get(item.registry) > 1 &&
              TRUSTED_REGISTRIES.includes(item.registry)) ||
            SCOPED_REGISTRIES.includes(item.registry) ||
            reviewPath.test(item.manifest);
          const scoped =
            matchDirectories || item.registry === "npm"
              ? new Map([
                  [
                    item.registry,
                    await detectPublisher(
                      root,
                      packageWorkflows(
                        item.registry === "swiftpm"
                          ? await swiftWorkflows(root, workflows, item)
                          : workflows,
                        item,
                        matchDirectories,
                        npm,
                      ),
                      item.registry,
                    ),
                  ],
                ])
              : publishers;
          return withPublisher(
            item,
            workflows,
            item.publisher_scope
              ? new Map([
                  [
                    item.registry,
                    await detectPublisher(
                      root,
                      packageWorkflows(workflows, {
                        ...item,
                        manifest: item.publisher_scope,
                      }),
                      item.registry,
                    ),
                  ],
                ])
              : scoped,
          );
        }),
    )
  )
    .filter(
      (item) =>
        !internalWorkload(item, extensions) ||
        config.publish?.includes(item.manifest) ||
        skip(
          item.manifest,
          `internal ${internalWorkload(item, extensions)} workload: no workflow publishes it and no source decision lists it under "publish"`,
        ),
    )
    .concat(
      containerPackages(containerFiles, workflows, coordinates),
      chromePackages,
    )
    .sort((left, right) => {
      const registryOrder =
        REGISTRIES.indexOf(left.registry) - REGISTRIES.indexOf(right.registry);
      return (
        registryOrder ||
        [left.manifest, left.name]
          .join("\0")
          .localeCompare([right.manifest, right.name].join("\0"))
      );
    });

  if (warning) {
    for (const item of packages) {
      (item.warnings ??= []).push(warning);
    }
  }
  await auditNuget(root, workflows, packages);
  await auditWrappers(root, packages);
  for (const p of packages) {
    consumers(p, workflows);
  }
  const inspection = {
    schema_version: 1,
    repository: {
      root,
      ...coordinates,
      release_workflow: releaseWorkflow(publishers),
    },
    packages,
  };
  if (workflows.length || packages.some((p) => p.registry === "conan")) {
    const integrations = await inventory(root, packages, {
      tenant:
        options.tenant ??
        (options.discoverTenant ? await discoverTenant() : null),
      slug:
        coordinates.github_owner &&
        `${coordinates.github_owner}/${coordinates.github_repository}`,
    });
    if (integrations.length) {
      inspection.integrations = integrations;
    }
    for (const pkg of packages.filter(
      (p) => p.registry === "conan" && p.distribution,
    )) {
      pkg.distribution.workflows =
        integrations.find((i) => i.kind === "conan")?.upload_jobs ?? [];
      pkg.distribution.integrations = integrations;
    }
  }
  const pages = pagesWorkflow(workflows);
  if (pages) {
    inspection.repository.pages_workflow = pages;
  }
  if (options.includeSkipped && skipped.length > 0) {
    inspection.skipped = skipped.sort((left, right) =>
      left.manifest.localeCompare(right.manifest),
    );
  }
  markIdentityConflicts([inspection]);
  return inspectManifestRepositories(inspection);
}

/**
 * Names the workflow that npm publishes from, or else the first registry's,
 * when exactly one workflow file publishes it with an OIDC token.
 */
function releaseWorkflow(publishers) {
  for (const registry of TRUSTED_REGISTRIES) {
    const workflow = publishers.get(registry)?.workflow;
    if (workflow) {
      return workflow;
    }
  }
  return null;
}

/** Registries whose publication evidence is scoped to one manifest. */
const SCOPED_REGISTRIES = [
  "maven-central",
  "packagist",
  "go-modules",
  "cmake",
  "swiftpm",
];

/** Benchmark/fixture manifests are internal unless a workflow releases them. */
function internalWorkload(item, extensions) {
  if (item.workflow) {
    return null;
  }
  if (item.registry === "npm" && extensions.has(item.manifest)) {
    return "VS Code extension";
  }
  const segment = item.manifest
    .split("/")
    .slice(0, -1)
    .find((part) => /^(?:bench(?:mark)?(?:es|s)?|perf)$/i.test(part));
  return segment ? "benchmark" : null;
}

/**
 * Packagist reads only the repository-root composer.json, so a same-name
 * descriptor in a subdirectory is a development copy of that distribution.
 * The root keeps the copy's declared version and the copy's publishing job.
 */
function canonicalComposer(parsed) {
  const composer = parsed.filter(
    (item) => item?.registry === "packagist" && !item.discovery_skip,
  );
  const root = composer.find((item) => item.manifest === "composer.json");
  if (!root) {
    return;
  }
  for (const copy of composer.filter(
    (item) => item !== root && item.name === root.name,
  )) {
    copy.discovery_skip = `Packagist reads only the repository-root composer.json; ${copy.manifest} is a development descriptor of ${root.name}`;
    copy.publishable = false;
    if (!root.version && copy.version) {
      root.version = copy.version;
      root.version_source = copy.manifest;
    }
    root.publisher_scope ??= copy.manifest;
  }
}

function withPublisher(item, workflows, publishers) {
  const publisher = item.publishable ? publishers.get(item.registry) : null;
  if (!publisher) {
    return item;
  }
  const result = { ...item };
  if (publisher.operation) {
    result.publish_operation = publisher.operation;
  }
  if (publisher.jobNames?.length) {
    result.workflow_job_names = publisher.jobNames;
  }
  if (publisher.fallbacks) {
    result.token_fallbacks = publisher.fallbacks;
  }
  if (publisher.policy) {
    result.publishing_policy = publisher.policy;
  }
  if (publisher.workflow) {
    result.workflow = publisher.workflow;
  }
  if (publisher.jobs.length > 0) {
    result.workflow_jobs = publisher.jobs;
  }
  if (publisher.callees?.length) {
    // Reusable workflows publish under the caller's identity; the callee
    // jobs are kept so setup and recovery act on the actual publishing job.
    result.workflow_callees = publisher.callees;
  }
  if (publisher.gate) {
    result.authentication_gate = { ...publisher.gate };
  }
  if (publisher.environment) {
    result.environment = publisher.environment;
  }
  if (publisher.candidates.length > 1) {
    result.workflow_candidates = publisher.candidates;
    result.workflow_details = publisher.details;
  }
  const credentials = credentialRequirements(item.registry, workflows);
  if (credentials) {
    result.credential_requirements = credentials;
  }
  const secrets = tokenSecrets(workflows, item.registry);
  const warnings = [
    ...publisher.warnings,
    // Tags and registry hooks release Go modules, Packagist packages and
    // CMake archives without a workflow, so only evidence is reported.
    ...(!publisher.workflow &&
    publisher.candidates.length === 0 &&
    !RELEASE_EVIDENCE.has(item.registry)
      ? [
          `no workflow publishes ${item.name} to ${item.registry}; CI releases will not reach it`,
        ]
      : []),
    ...secrets
      .filter(
        (s, i) =>
          secrets.findIndex((a) => a.secret === s.secret) === i &&
          !publisher.policy?.includes("oidc") &&
          publisher.policy !== "mixed-authentication",
      )
      .map((secret) => tokenSecretWarning(item.registry, secret)),
  ];
  if (warnings.length > 0) {
    result.warnings = [...(item.warnings ?? []), ...warnings];
  }
  if (secrets.length > 0) {
    result.token_secrets = [...new Set(secrets.map((item) => item.secret))];
  }
  return result;
}

async function collectManifests(directory, manifests, dockerfiles) {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const item = path.join(directory, entry.name);
    if (entry.isDirectory() && !IGNORED_DIRECTORIES.has(entry.name)) {
      await collectManifests(item, manifests, dockerfiles);
    } else if (entry.isFile() && CONTAINER_FILES.has(entry.name)) {
      dockerfiles.push(item);
    } else if (
      entry.isFile() &&
      (MANIFEST_NAMES.has(entry.name) ||
        /\.(?:csproj|fsproj|vbproj|nuspec|gemspec)$/.test(entry.name))
    ) {
      manifests.push(item);
    }
  }
}

async function parseManifest(manifestPath, manifest, root, config = {}) {
  const contents = await readManifest(manifestPath);
  const filename = path.basename(manifestPath);
  switch (filename) {
    case "CMakeLists.txt":
    case "conanfile.py":
    case "vcpkg.json":
      return cppDistribution(contents, filename, manifest, manifestPath);
    case "jsr.json":
    case "deno.json": {
      const value = JSON.parse(contents);
      return value.name && value.version
        ? packageInfo("jsr", value.name, value.version, manifest)
        : null;
    }
    case "package.json":
      return parseNpm(contents, manifest);
    case "Cargo.toml":
      return parseCargo(
        await cargoContents(contents, manifestPath, root),
        manifest,
      );
    case "pyproject.toml":
      return parsePyproject(contents, manifest);
    case "setup.py":
      return packageInfo(
        "pypi",
        capture(contents, /\bname\s*=\s*['"]([^'"]+)/) ??
          "unknown-python-package",
        capture(contents, /\bversion\s*=\s*['"]([^'"]+)/),
        manifest,
      );
    case "go.mod": {
      const item = packageInfo(
        "go-modules",
        capture(contents, /^\s*module\s+(\S+)/m) ?? "unknown-go-module",
        await versionFile(manifestPath),
        manifest,
      );
      if (item.version) {
        item.version = `v${item.version.replace(/^v/, "")}`;
        item.version_source = path.posix.join(
          path.posix.dirname(manifest),
          "VERSION",
        );
      }
      return item;
    }
    case "pom.xml":
      return parseMaven(contents, manifest);
    case "build.gradle":
    case "build.gradle.kts":
      return gradleDistribution(contents, manifest, manifestPath);
    case "Package.swift":
      return swiftDistribution(
        contents,
        manifest,
        root,
        config.swiftpm?.find((item) => item.manifest === manifest),
      );
    case "composer.json":
      return parseComposer(contents, manifest);
    default:
      if (filename.endsWith(".gemspec")) {
        return packageInfo(
          "rubygems",
          capture(contents, /\.name\s*=\s*['"]([^'"]+)/) ??
            "unknown-ruby-package",
          capture(contents, /\.version\s*=\s*['"]([^'"]+)/),
          manifest,
        );
      }
      if (filename.endsWith(".nuspec")) {
        const id = xmlTag(contents, "id");
        const version = xmlTag(contents, "version");
        return id && /^[\w.-]+$/.test(id) && /^\d/.test(version)
          ? packageInfo("nuget", id, version, manifest)
          : null;
      }
      if (/\.(?:csproj|fsproj|vbproj)$/.test(filename)) {
        return parseDotnet(contents, manifestPath, manifest);
      }
      return null;
  }
}

function parseNpm(contents, manifest) {
  const metadata = parseJson(contents, manifest);
  if (!metadata.name) {
    return null;
  }
  const publishable = metadata.private !== true;
  const result = packageInfo(
    "npm",
    metadata.name,
    metadata.version ?? null,
    manifest,
    publishable,
    publishable ? [] : ["package.json marks this package as private"],
  );
  const hooks = ["prepack", "prepare"].filter((key) => metadata.scripts?.[key]);
  if (hooks.length) {
    result.npm_build_hooks = hooks;
  }
  return result;
}

async function cargoContents(contents, manifestPath, root) {
  if (
    !/version\s*\.\s*workspace\s*=\s*true|version\s*=\s*\{\s*workspace\s*=\s*true/.test(
      contents,
    )
  ) {
    return contents;
  }
  const section = tomlSection(contents, "package") ?? "";
  const explicit = tomlString(section, "workspace");
  let directory = explicit
    ? path.resolve(path.dirname(manifestPath), explicit)
    : path.dirname(manifestPath);
  while (directory === root || directory.startsWith(`${root}${path.sep}`)) {
    let workspace;
    try {
      workspace = await readManifest(path.join(directory, "Cargo.toml"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    if (workspace && tomlSection(workspace, "workspace") !== null) {
      const version = tomlString(
        tomlSection(workspace, "workspace.package") ?? "",
        "version",
      );
      return version
        ? contents.replace(
            /version\s*\.\s*workspace\s*=\s*true|version\s*=\s*\{\s*workspace\s*=\s*true\s*\}/,
            `version = "${version}"`,
          )
        : contents;
    }
    if (explicit || directory === root) {
      break;
    }
    directory = path.dirname(directory);
  }
  return contents;
}

function parseCargo(contents, manifest) {
  const section = tomlSection(contents, "package");
  if (!section) {
    return null;
  }
  const name = tomlString(section, "name");
  if (!name) {
    return null;
  }
  const publishable = !/^\s*publish\s*=\s*false\s*$/m.test(section);
  return packageInfo(
    "crates-io",
    name,
    tomlString(section, "version"),
    manifest,
    publishable,
    publishable ? [] : ["Cargo.toml disables publishing"],
  );
}

function parsePyproject(contents, manifest) {
  const section =
    tomlSection(contents, "project") ?? tomlSection(contents, "tool.poetry");
  const name = section && tomlString(section, "name");
  if (!name) {
    return null;
  }
  const item = packageInfo(
    "pypi",
    name,
    tomlString(section, "version"),
    manifest,
  );
  const required = tomlString(section, "requires-python");
  if (required) {
    item.requires_python = required;
  }
  return item;
}

function parseDotnet(contents, manifestPath, manifest) {
  if (
    (/^(?:win)?exe$/i.test(xmlTag(contents, "OutputType")) &&
      /<ProjectReference\b/i.test(contents) &&
      !xmlTag(contents, "PackageId") &&
      !/^true$/i.test(xmlTag(contents, "IsPackable"))) ||
    /^true$/i.test(xmlTag(contents, "IsTestProject"))
  ) {
    return {
      manifest,
      publishable: false,
      discovery_skip: "MSBuild test or executable consumer",
    };
  }
  if (xmlTag(contents, "IsPackable")?.toLowerCase() === "false") {
    return {
      manifest,
      publishable: false,
      discovery_skip: "MSBuild IsPackable is false",
    };
  }
  return packageInfo(
    "nuget",
    xmlTag(contents, "PackageId") ??
      xmlTag(contents, "AssemblyName") ??
      path.basename(manifestPath, path.extname(manifestPath)),
    dotnetVersion(contents),
    manifest,
  );
}

function dotnetVersion(contents) {
  const literal = (tag) => {
    const value = xmlTag(contents, tag);
    return value && !value.includes("$(") ? value : null;
  };
  const explicit = literal("PackageVersion") ?? literal("Version");
  if (explicit) {
    return explicit;
  }
  // MSBuild derives Version from VersionPrefix and VersionSuffix.
  const prefix = literal("VersionPrefix");
  const suffix = literal("VersionSuffix");
  return prefix ? (suffix ? `${prefix}-${suffix}` : prefix) : null;
}

function parseMaven(contents, manifest) {
  const artifact = xmlTag(contents, "artifactId") ?? "unknown-maven-artifact";
  const group = xmlTag(contents, "groupId");
  return packageInfo(
    "maven-central",
    group ? `${group}:${artifact}` : artifact,
    xmlTag(contents, "version"),
    manifest,
  );
}

function parseComposer(contents, manifest) {
  const metadata = parseJson(contents, manifest);
  if (!metadata.name) {
    return null;
  }
  return packageInfo(
    "packagist",
    metadata.name,
    metadata.version ?? null,
    manifest,
  );
}

function packageInfo(
  registry,
  name,
  version,
  manifest,
  publishable = true,
  problems = [],
) {
  const result = {
    registry,
    name,
    version: version ?? null,
    manifest,
    publishable,
  };
  if (problems.length > 0) {
    result.problems = problems;
  }
  return result;
}

/** A plain sibling VERSION file, as release tooling for Go/C++ often keeps. */
export async function versionFile(manifestPath) {
  try {
    const value = (
      await readManifest(path.join(path.dirname(manifestPath), "VERSION"))
    ).trim();
    return /^v?\d+(?:\.\d+){1,3}(?:[-+][\w.-]+)?$/.test(value) ? value : null;
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// Editors on Windows may save a byte order mark; npm and Cargo accept it.
async function readManifest(manifest) {
  return (await readFile(manifest, "utf8")).replace(/^\uFEFF/, "");
}

function parseJson(contents, manifest) {
  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(`invalid JSON in ${manifest}: ${error.message}`, {
      cause: error,
    });
  }
}

function tomlSection(contents, name) {
  const escaped = name.replaceAll(".", "\\.");
  return capture(
    contents,
    new RegExp(`^\\[${escaped}\\]\\s*$([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m"),
  );
}

function tomlString(section, key) {
  return capture(section, new RegExp(`^\\s*${key}\\s*=\\s*['"]([^'"]+)`, "m"));
}

function xmlTag(contents, tag) {
  return capture(
    contents,
    new RegExp(`<${tag}(?:\\s[^>]*)?>\\s*([^<]+?)\\s*</${tag}>`, "s"),
  );
}

function capture(contents, expression) {
  return expression.exec(contents)?.[1] ?? null;
}

function relativePath(root, item) {
  return path.relative(root, item).split(path.sep).join("/");
}

async function githubCoordinates(root, manifests) {
  const { url, warning } = await gitOrigin(root);
  const remote = parseGithubUrl(url);
  if (remote) {
    return remote;
  }
  const missing = { github_owner: null, github_repository: null, warning };
  if (warning?.startsWith("Ambiguous")) {
    return missing;
  }
  for (const manifest of manifests) {
    const filename = path.basename(manifest);
    const contents = await readManifest(manifest);
    let repository;
    if (filename === "package.json") {
      const metadata = parseJson(contents, relativePath(root, manifest));
      repository =
        typeof metadata.repository === "string"
          ? metadata.repository
          : metadata.repository?.url;
    } else if (filename === "Cargo.toml") {
      const packageSection = tomlSection(contents, "package");
      repository = packageSection && tomlString(packageSection, "repository");
    }
    const coordinates = parseGithubUrl(repository);
    if (coordinates) {
      return coordinates;
    }
  }
  return missing;
}

function parseGithubUrl(remote) {
  const match =
    /^(?:git\+)?(?:(?:https|ssh):\/\/(?:[^/\s@]+@)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      remote,
    );
  return match ? { github_owner: match[1], github_repository: match[2] } : null;
}
