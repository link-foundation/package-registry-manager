import { auditRepository } from "./repository-audit.mjs";
import { selectedInspection } from "./readiness.mjs";
import { markIdentityConflicts } from "./identity-conflicts.mjs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discoverTenant } from "./jfrog.mjs";
import { inspectRepository } from "./discovery.mjs";
import { githubServices } from "./github.mjs";
import { probeRegistryState } from "./registry-state.mjs";
import { RELEASE_FAILURE_PATTERNS } from "./publishing-policy.mjs";
import { identityCommand } from "./repository-identity.mjs";
import { tokenExpiryFindings } from "./crates-tokens.mjs";
import { scriptReferences } from "./publishers.mjs";
import { fetchVersionSidecars } from "./scan-sidecars.mjs";
import { openScanFiles } from "./account-tree.mjs";
import {
  checkpointPath,
  readCheckpoint,
  writeCheckpoint,
} from "./scan-checkpoint.mjs";

/** Only files used by existing discovery; no full repository clones for scans. */
export const SCAN_MATCHES = [
  ...[
    "CMakeLists.txt",
    "conanfile.py",
    "conanfile.txt",
    "conan.lock",
    "vcpkg.json",
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "setup.py",
    "go.mod",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Package.swift",
    "composer.json",
    "jsr.json",
    "deno.json",
    "*.csproj",
    "*.fsproj",
    "*.vbproj",
    "*.nuspec",
    "*.gemspec",
    "Dockerfile*",
    "Containerfile*",
    "docker-compose*.yml",
    "docker-compose*.yaml",
    "compose*.yml",
    "compose*.yaml",
  ].map((name) => `**/${name}`),
  ".github/workflows/*.yml",
  ".github/workflows/*.yaml",
  ".github/actions/**/action.yml",
  ".github/actions/**/action.yaml",
  ".package-registry-manager.json",
  ".package-registry-manager-scans.json",
];

export function packageFindings(inspection) {
  const slug = `${inspection.repository.github_owner}/${inspection.repository.github_repository}`;
  return inspection.packages
    .filter((item) => item.publishable)
    .flatMap((item) => {
      const common = {
        repository: slug,
        registry: item.registry,
        package: item.name,
        manifest: item.manifest,
      };
      const findings = [];
      if (
        item.exists_on_registry === undefined &&
        (item.registry_http_status || item.registry_state_reason)
      ) {
        findings.push({
          ...common,
          type: "registry-state-unknown",
          evidence: {
            http_status: item.registry_http_status,
            reason:
              item.registry_state_reason ??
              "registry state could not be determined",
          },
        });
      }
      if (item.exists_on_registry === false) {
        findings.push({ ...common, type: "unpublished" });
      } else if (item.manifest_version_exists === false || item.version_state) {
        findings.push({
          ...common,
          type: item.version_state ?? "manifest-version-absent",
          evidence: {
            expected_version: item.version,
            latest_version: item.latest_version,
            url: item.version_evidence_url ?? item.registry_evidence_url,
          },
        });
      }
      if (
        item.exists_on_registry === true &&
        item.trusted_publishing === false &&
        ["npm", "crates-io", "pypi", "nuget"].includes(item.registry)
      ) {
        findings.push({
          ...common,
          type: "published-without-trusted-publishing",
        });
      }
      const others = (item.configured_publishers ?? []).filter(
        (publisher) =>
          publisher.repository.toLowerCase() !== slug.toLowerCase(),
      );
      if (others.length) {
        findings.push({
          ...common,
          type: "trusted-publisher-other-repository",
          evidence: others,
        });
      }
      return findings;
    });
}

async function writeSnapshot(root, slug, files) {
  for (const file of files) {
    if (
      typeof file.path !== "string" ||
      file.path.includes("\\") ||
      file.path.includes(":") ||
      file.path
        .split("/")
        .some(
          (part) => !part || part === "." || part === ".." || part === ".git",
        )
    ) {
      throw new Error("unsafe repository file path");
    }
    if (typeof file.content !== "string") {
      throw new Error("gh-manager returned no file content");
    }
    const target = path.join(root, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content);
  }
  await mkdir(path.join(root, ".git"), { recursive: true });
  await writeFile(
    path.join(root, ".git/config"),
    `[remote "origin"]\n  url = https://github.com/${slug}.git\n`,
  );
}

/** Keep snapshots alive only for the callback; cleanup also runs after errors. */
export async function withAccountScan(options, callback) {
  if (
    Boolean(options.org) === Boolean(options.user) ||
    !/^[\w.-]+$/.test(options.org ?? options.user)
  ) {
    throw new Error("choose exactly one valid --org or --user");
  }
  const github = options.github ?? githubServices(options);
  const directory = await mkdtemp(path.join(os.tmpdir(), "prm-account-"));
  try {
    const tenant = options.offline ? null : await discoverTenant();
    const listed = await github.repos.list({
      org: options.org,
      user: options.user,
      includeArchived: true,
      includeForks: true,
    });
    const includeInactive = options.rotateToken || options.migrate;
    const repositories = includeInactive
      ? listed
      : listed.filter((repo) => !repo.archived && !repo.fork);
    const scan = {
      schema_version: 1,
      account: options.org ?? options.user,
      repositories: [],
      findings: [],
      skipped_archived: includeInactive
        ? []
        : listed
            .filter((repo) => repo.archived)
            .map((repo) => repo.full_name)
            .sort(),
    };
    if (options.cratesTokens) {
      scan.findings.push(
        ...tokenExpiryFindings(
          options.cratesTokens,
          scan.account,
          options.tokenExpiryDays,
        ),
      );
    }
    for (const [index, repo] of repositories.entries()) {
      const slug = repo.full_name;
      const item = {
        repository: slug,
        default_branch: repo.default_branch,
        errors: [],
      };
      const onError = (error) => item.errors.push(error);
      const findingStart = scan.findings.length;
      const prefix = `[${index + 1}/${repositories.length}] ${slug}`;
      const announce = (message) =>
        options.scanProgress?.(`${prefix} ${message}`);
      announce("started");
      let checkpoint;
      let saved;
      try {
        if (!/^[\w.-]+\/[\w.-]+$/.test(slug)) {
          throw new Error("gh-manager returned an invalid repository name");
        }
        const root = path.join(directory, String(index));
        // One immutable commit for every read, so sidecars match manifests.
        const ref = await headCommit(github, slug, repo.default_branch);
        if (ref !== repo.default_branch) {
          item.commit = ref;
        }
        checkpoint = checkpointPath(options, slug);
        saved = await readCheckpoint(
          checkpoint,
          slug,
          item.commit,
          options.scanProgress,
        );
        if (
          saved &&
          (options.liveSettings || options.statusOnly) &&
          !options.offline
        ) {
          const inspection = saved.item.inspection;
          await mkdir(root, { recursive: true });
          inspection.repository.root = root;
          const selected = selectedInspection(inspection, options);
          const refreshed = await (options.probe ?? probeRegistryState)(
            selected,
            { ...options, repository: root, onError },
          );
          const mutable = new Map(
            refreshed.packages.map((pkg) => [
              JSON.stringify([pkg.registry, pkg.name, pkg.manifest]),
              pkg,
            ]),
          );
          inspection.packages = inspection.packages.map(
            (pkg) =>
              mutable.get(
                JSON.stringify([pkg.registry, pkg.name, pkg.manifest]),
              ) ?? pkg,
          );
          saved.findings = [
            ...saved.findings.filter((f) => !f.package),
            ...packageFindings(inspection),
          ];
          if (item.errors.length) {
            saved.item.status = "incomplete";
            saved.item.errors = item.errors;
            saved.item.error = item.errors
              .map((error) => error.message)
              .join("; ");
          }
        }
        if (saved) {
          scan.findings.push(...saved.findings);
          scan.repositories.push(saved.item);
          announce("resumed from checkpoint");
          await options.onRepository?.(
            saved.item,
            saved.findings,
            index + 1,
            repositories.length,
          );
          continue;
        }
        const read =
          github.scanRequest &&
          openScanFiles({
            slug,
            ref,
            request: github.scanRequest,
            clone: options.cloneScanTree,
            pause: options.sleep,
            progress: options.scanProgress,
            limit: options.scanBlobLimit,
          });
        const readFiles = async (
          match,
          excludeUnpublishedDirectories = false,
        ) => {
          if (!read) {
            return github.repos.files(slug, { match, content: true, ref });
          }
          const { files, errors } = await read(
            match,
            excludeUnpublishedDirectories,
          );
          errors.forEach(onError);
          return files;
        };
        const files = await readFiles(SCAN_MATCHES, !options.verbose);
        // Fetch only scripts named by manifests/workflows, rather than all source blobs.
        const scripts = scriptReferences(
          files.flatMap((file) => (file.content ?? "").split(/\r?\n/)),
        )
          .map((reference) => reference.replace(/^(?:\.{1,2}\/)+/, ""))
          .filter((reference) => !reference.split("/").includes(".."));
        if (scripts.length) {
          try {
            files.push(
              ...(await readFiles(scripts.map((script) => `**/${script}`))),
            );
          } catch (error) {
            onError({ stage: "discovery", message: error.message });
          }
        }
        const sidecars = await fetchVersionSidecars(
          { repos: { files: (_slug, { match }) => readFiles(match) } },
          slug,
          files,
          ref,
          onError,
        );
        if (sidecars.requested.length) {
          item.version_sidecars = sidecars;
        }
        await writeSnapshot(root, slug, files);
        const discovered = await inspectRepository(root, {
          tenant,
          includeSkipped: options.verbose,
          onError,
        });
        if (
          options.statusOnly ||
          options.package ||
          options.registries?.length
        ) {
          discovered.packages = selectedInspection(
            discovered,
            options,
          ).packages;
        }
        item.inspection = discovered;
        if (discovered.integrations) {
          item.integrations = discovered.integrations;
        }
        if (!options.offline) {
          // Probe packages independently so an unexpected failure retains peers.
          const packages = [];
          const gateReads = new Map();
          for (const pkg of discovered.packages) {
            try {
              const inspection = await (options.probe ?? probeRegistryState)(
                { ...discovered, packages: [pkg] },
                {
                  ...options,
                  gateReads,
                  onError,
                  runIdentity: async (program, args, context) =>
                    program === "gh" &&
                    args.includes(".full_name") &&
                    args.includes(`repos/${slug}`)
                      ? slug
                      : identityCommand(program, args, {
                          ...options,
                          // The outer identity query already owns this cache key.
                          probeReads: undefined,
                          onNpmExpired: context?.onNpmExpired,
                          repository: root,
                        }),
                  repository: root,
                },
              );
              item.inspection.repository = inspection.repository;
              packages.push(...inspection.packages);
            } catch (error) {
              onError({
                stage: "registry",
                manifest: pkg.manifest,
                package: pkg.name,
                message: error.message,
              });
              packages.push(pkg);
            }
          }
          item.inspection.packages = packages;
        }
        scan.findings.push(...packageFindings(item.inspection));
        if (!options.offline && !options.statusOnly) {
          await releaseHealth(github, item, scan.findings, onError);
          if (options.inspectProtection) {
            const evidence = await auditRepository(item.inspection, {
              github,
              branch: item.default_branch,
              failed: scan.findings
                .slice(findingStart)
                .map((f) => f.evidence?.runId),
            });
            if (evidence) {
              scan.findings.push({
                type: "branch-protection",
                repository: item.repository,
                evidence,
              });
            }
          }
        }
      } catch (error) {
        if (saved) {
          throw error;
        }
        onError({ stage: "repository", message: error.message });
      }
      item.status = item.errors.length ? "incomplete" : "complete";
      if (item.errors.length) {
        item.error = item.errors
          .map(
            (error) =>
              `${error.manifest ? `${error.manifest}: ` : ""}${error.message}`,
          )
          .join("; ");
      } else {
        delete item.errors;
      }
      scan.repositories.push(item);
      const findings = scan.findings.slice(findingStart);
      await writeCheckpoint(checkpoint, item, findings);
      announce(`${item.status}${item.error ? `: ${item.error}` : ""}`);
      await options.onRepository?.(
        item,
        findings,
        index + 1,
        repositories.length,
      );
    }
    const conflicts = markIdentityConflicts(
      scan.repositories.flatMap((item) =>
        item.inspection ? [item.inspection] : [],
      ),
    );
    for (const conflict of conflicts) {
      scan.findings.push({
        type: "package-identity-conflict",
        repository: conflict.sources
          .map((source) => source.repository)
          .join(", "),
        registry: conflict.identity.split(":")[0],
        package: conflict.identity.slice(conflict.identity.indexOf(":") + 1),
        evidence: conflict,
      });
    }
    return await callback(scan, github);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The default branch's commit, or the branch itself when unreadable. */
async function headCommit(github, slug, branch) {
  if (!github.rest?.request || !branch) {
    return branch;
  }
  try {
    const commit = await github.rest.request(
      `/repos/${slug}/commits/${encodeURIComponent(branch)}`,
    );
    return /^[0-9a-f]{40}$/.test(commit?.sha ?? "") ? commit.sha : branch;
  } catch {
    return branch;
  }
}

/** Only inspect the newest default-branch release; successful runs need no logs. */
async function releaseHealth(github, item, findings, onError) {
  const workflows = new Set(
    [
      item.inspection.repository.release_workflow,
      ...item.inspection.packages.flatMap((pkg) => [
        pkg.workflow,
        ...(pkg.workflow_candidates ?? []),
      ]),
    ].filter(Boolean),
  );
  for (const workflow of workflows) {
    try {
      if (!item.default_branch) {
        throw new Error(
          "repository has no default branch for release inspection",
        );
      }
      const runs = [];
      for (const event of ["push", "workflow_dispatch"]) {
        let listed;
        try {
          listed = await github.runs.list(item.repository, {
            workflow,
            branch: item.default_branch,
            event,
            limit: 1,
          });
        } catch (error) {
          if (!/404/.test(error.message)) {
            throw error;
          }
          listed = await github.runs.list(item.repository, {
            workflow,
            event,
          });
        }
        runs.push(...listed);
      }
      const latest = runs
        .filter(
          (run) =>
            run.head_branch === item.default_branch &&
            ["push", "workflow_dispatch"].includes(run.event),
        )
        .sort(
          (left, right) =>
            String(right.created_at).localeCompare(String(left.created_at)) ||
            right.id - left.id,
        )[0];
      if (latest?.conclusion !== "failure") {
        continue;
      }
      const evidence = {
        repository: item.repository,
        workflow,
        runId: latest.id,
        runUrl: latest.html_url,
        conclusion: latest.conclusion,
      };
      // Preserve known failed-release health even if its diagnostic logs expired.
      const finding = {
        repository: item.repository,
        type: "release-failing",
        evidence,
      };
      findings.push(finding);
      evidence.matches = await github.runs
        .logs(latest.id, {
          repo: item.repository,
          grep: RELEASE_FAILURE_PATTERNS,
        })
        .catch((error) => {
          if (/GitHub log download (?:404|410)/.test(error.message)) {
            return { status: "logs-expired", matches: [] };
          }
          throw error;
        });
    } catch (error) {
      onError({ stage: "release", workflow, message: error.message });
    }
  }
}

export async function scanRepositories(options) {
  return withAccountScan(options, (scan) => {
    for (const item of scan.repositories) {
      if (item.inspection) {
        item.inspection.repository.root = `https://github.com/${item.repository}`;
      }
    }
    return scan;
  });
}

export function renderScan(scan) {
  const rows = ["Repository\tRegistry\tPackage\tFinding"];
  for (const slug of scan.skipped_archived ?? []) {
    rows.push(`${slug}\t-\t-\tskipped archived`);
  }
  for (const item of scan.findings) {
    rows.push(
      `${item.repository}\t${item.registry ?? "-"}\t${item.package ?? "-"}\t${item.evidence?.summary ?? item.type.replaceAll("-", " ")}${item.evidence?.expires_at ? `: ${item.evidence.name} expires ${item.evidence.expires_at}` : ""}`,
    );
  }
  for (const item of scan.repositories.filter((repo) => repo.error)) {
    rows.push(`${item.repository}\t-\t-\tscan incomplete: ${item.error}`);
  }
  for (const repo of scan.repositories) {
    for (const pkg of repo.inspection?.packages ?? []) {
      if (
        !pkg.publishable ||
        scan.findings.some(
          (finding) =>
            finding.repository === repo.repository &&
            finding.package === pkg.name &&
            finding.registry === pkg.registry,
        )
      ) {
        continue;
      }
      const status =
        pkg.exists_on_registry === undefined
          ? "registry state unknown"
          : pkg.publishing_policy === "oidc-with-token-fallback"
            ? "trusted publishing + token fallback"
            : pkg.trusted_publishing === true
              ? "published with trusted publishing"
              : "published; trusted publishing unknown";
      rows.push(`${repo.repository}\t${pkg.registry}\t${pkg.name}\t${status}`);
    }
  }
  return `${rows.join("\n")}\n`;
}
