import { probePackage } from "./registry-state.mjs";
import { repositorySlug } from "./repository-identity.mjs";

/** The successful npm CLI line binds each name to the actual released version. */
function* publicationLines(source, names) {
  for (const match of source.matchAll(
    /(?:^|\s)(?:\+|Published)\s+((?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*)@([0-9][0-9A-Za-z.+-]*)(?=\s|$)/g,
  )) {
    if (names.includes(match[1])) {
      yield [match[1], match[2]];
    }
  }
}

export function publishedNpmVersions(source, names) {
  return new Map(publicationLines(source, names));
}

/** Verify every generated name against its own exact public version after CI. */
export async function verifyNpmRelease(session, runId) {
  const item = session.plan.package;
  const names = (item.generated_alias ?? item.generated_artifact)?.names ?? [
    item.name,
  ];
  const slug = repositorySlug(session.plan.repository);
  const capture = (args) =>
    session.capture({
      command: {
        program: "gh",
        args: ["run", "view", String(runId), "--repo", slug, ...args],
      },
      cwd: ".",
    });
  const result = await capture(["--json", "jobs"]);
  if (result.code !== 0) {
    throw new Error(
      "release jobs are unavailable; exact alias versions remain unverified",
    );
  }
  const versions = new Map();
  for (const job of JSON.parse(result.stdout).jobs ?? []) {
    const log = await capture(["--job", String(job.databaseId), "--log"]);
    if (log.code !== 0) {
      continue;
    }
    for (const entry of publishedNpmVersions(String(log.stdout), names)) {
      versions.set(...entry);
    }
  }
  const evidence = [];
  for (const name of names) {
    const version = versions.get(name);
    if (!version) {
      throw new Error(
        `successful release log does not establish the actual version for ${name}`,
      );
    }
    const state = await (session.options.probePackage ?? probePackage)(
      { ...item, name, version },
      session.options,
    );
    if (state.manifest_version_exists !== true) {
      throw new Error(
        `exact released version ${name}@${version} remains unverified`,
      );
    }
    evidence.push({ name, version, url: state.version_evidence_url });
  }
  return evidence;
}

// A branch run can create a version commit after checkout. Resolve each name
// independently, never inferring the published version from a local manifest.
export async function resolveRunVersions(release, names, slug, capture) {
  if (
    !names.length ||
    release.version ||
    release.state !== "succeeded" ||
    !release.run?.id
  ) {
    return;
  }
  const versions = new Map();
  for (const job of release.jobs
    .filter(
      (j) =>
        j.id &&
        j.conclusion === "success" &&
        [j, ...(j.steps ?? []).filter((s) => s.conclusion === "success")].some(
          (s) =>
            /publish|release/i.test(s.name) &&
            !/preflight|smoke|check|preview/i.test(s.name),
        ),
    )
    .slice(0, 8)) {
    const read = (flags) =>
      capture({
        command: {
          program: "gh",
          args: ["api", ...flags, `repos/${slug}/actions/jobs/${job.id}/logs`],
        },
        cwd: ".",
      });
    let result = await read([]);
    if (
      result.code !== 0 &&
      result.stderr?.includes("--allow-escape-sequences")
    ) {
      result = await read(["--allow-escape-sequences"]);
    }
    if (result.code !== 0) {
      continue;
    }
    for (const [name, version] of publicationLines(result.stdout, names)) {
      versions.set(
        name,
        versions.has(name) && versions.get(name) !== version ? null : version,
      );
    }
  }
  release.npm_versions = Object.fromEntries(versions);
  const unique = new Set(versions.values());
  if (unique.size === 1) {
    release.version = [...unique][0];
  }
}
