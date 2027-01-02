import { npmArtifact } from "./npm-consumer.mjs";
import { registryDocument } from "./request-policy.mjs";

/** Normalize NuGet identity versions for flat-container comparisons. */
export function normalizedNugetVersion(version) {
  const release =
    /^([0-9]+(?:\.[0-9]+){0,3})(-[0-9a-z-]+(?:\.[0-9a-z-]+)*)?(?:\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)?$/i.exec(
      version ?? "",
    );
  if (!release) {
    return undefined;
  }
  const parts = release[1].split(".").map((part) => BigInt(part).toString());
  while (parts.length < 3) {
    parts.push("0");
  }
  if (parts.length === 4 && parts[3] === "0") {
    parts.pop();
  }
  return parts.join(".") + (release[2]?.toLowerCase() ?? "");
}

/** Exact-version evidence is independent from name presence and publisher settings. */
export async function versionEvidence(item, document, url, options, getJson) {
  const expected = item.version;
  const state = { registry_evidence_url: url };
  let versions;
  switch (item.registry) {
    case "npm": {
      state.latest_version = document.version;
      state.registry_description = document.description;
      state.registry_owners = (document.maintainers ?? []).map(
        (owner) => owner.name,
      );
      state.registry_repository =
        document.repository?.url ?? document.repository;
      if (expected) {
        state.version_evidence_url = `${url.slice(0, -"latest".length)}${encodeURIComponent(expected)}`;
        const exact = await getJson(state.version_evidence_url, options);
        if (
          exact === null ||
          (exact?.version === expected && exact.name === item.name)
        ) {
          state.manifest_version_exists = exact !== null;
          if (exact && item.registry === "npm") {
            if (options.requireIntegrity) {
              Object.assign(
                state,
                await npmArtifact(
                  item.name,
                  expected,
                  options,
                  exact,
                  new URL(url).origin,
                ),
              );
            }
            state.version_trusted = Boolean(exact._npmUser?.trustedPublisher);
            state.version_commit = exact.gitHead;
            state.version_provenance = Boolean(
              exact.dist?.attestations?.provenance,
            );
            state.version_publisher = exact._npmUser?.trustedPublisher?.id;
          }
        } else {
          state.registry_state_reason =
            "exact-version lookup failed or returned invalid metadata";
        }
      }
      break;
    }
    case "crates-io":
      state.latest_version = document.crate?.max_version;
      state.registry_repository = document.crate?.repository;
      state.version_evidence_url = expected
        ? `${url}/${encodeURIComponent(expected)}`
        : undefined;
      if (expected) {
        const exact = await getJson(state.version_evidence_url, options);
        if (
          exact === null ||
          (exact?.version?.num === expected &&
            exact.version.crate === item.name)
        ) {
          state.manifest_version_exists = exact !== null;
        } else {
          state.registry_state_reason =
            "exact-version lookup failed or returned invalid metadata";
        }
      }
      break;
    case "rubygems":
      if (!options.statusOnly) {
        state.registry_state_reason =
          "exact-version lookup is unsupported for this provider";
        break;
      }
      state.latest_version = document.version;
      if (expected) {
        state.version_evidence_url = url.replace("/gems/", "/versions/");
        const releases = await getJson(state.version_evidence_url, options);
        if (
          Array.isArray(releases) &&
          releases.every((v) => typeof v.number === "string")
        ) {
          versions = releases.map((v) => v.number);
        } else {
          state.registry_state_reason =
            "RubyGems versions unavailable; check the gem version list";
        }
      }
      break;
    case "docker-hub":
      if (expected) {
        state.version_evidence_url = `${url}/tags/${encodeURIComponent(expected)}`;
        const tag = await getJson(state.version_evidence_url, options);
        if (tag === null || tag?.name === expected) {
          state.manifest_version_exists = tag !== null;
        } else {
          state.registry_state_reason =
            "Docker Hub tag unavailable; check repository tags";
        }
      }
      break;
    case "pypi":
      state.latest_version = document.info?.version;
      versions = Object.keys(document.releases ?? {});
      break;
    case "nuget":
      state.latest_version = document.versions.at(-1);
      if (expected && normalizedNugetVersion(expected) === undefined) {
        state.version_evidence_url = url;
        state.registry_state_reason = "invalid NuGet manifest version";
      } else {
        versions = document.versions;
      }
      break;
    case "packagist":
      // p2/<name>.json carries tagged stable releases only (dev branches live
      // in ~dev.json), so a match is an exact stable tag read back from Packagist.
      versions = document.packages?.[item.name]?.map((value) =>
        value.version.replace(/^v/, ""),
      );
      state.stable_tag = document.packages?.[item.name]?.find(
        (value) =>
          value.version.replace(/^v/, "") === expected?.replace(/^v/, ""),
      )?.version;
      state.latest_version = document.packages?.[item.name]?.[0]?.version;
      break;
    case "jsr":
      state.latest_version = document.latest;
      versions = Object.keys(document.versions ?? {});
      break;
    default:
      state.registry_state_reason =
        "exact-version lookup is unsupported for this provider";
  }
  if (expected && Array.isArray(versions)) {
    state.manifest_version_exists = versions.some((version) =>
      item.registry === "nuget"
        ? normalizedNugetVersion(expected) !== undefined &&
          normalizedNugetVersion(version) === normalizedNugetVersion(expected)
        : version ===
          (item.registry === "packagist"
            ? expected.replace(/^v/, "")
            : expected),
    );
    state.version_evidence_url = url;
  }
  if (
    expected &&
    state.manifest_version_exists === undefined &&
    state.registry_state_reason
  ) {
    state.version_state = "manifest-version-unknown";
  }
  if (!expected) {
    state.version_state = "manifest-version-unresolved";
  } else if (state.manifest_version_exists === false) {
    state.version_state = olderVersion(expected, state.latest_version)
      ? "stale-manifest-version"
      : "manifest-version-absent";
  }
  return Object.fromEntries(
    Object.entries(state).filter(([, value]) => value !== undefined),
  );
}

/** Compare numeric release components only; incomparable versions stay absent, not stale. */
export function olderVersion(expected, latest) {
  if (
    !/^v?\d+\.\d+\.\d+$/.test(expected) ||
    !/^v?\d+\.\d+\.\d+$/.test(latest ?? "")
  ) {
    return false;
  }
  const left = expected.replace(/^v/, "").split(".").map(BigInt);
  const right = latest.replace(/^v/, "").split(".").map(BigInt);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) {
      return left[i] < right[i];
    }
  }
  return false;
}

// The proxy protocol requires canonical SemVer, with only +incompatible metadata.
function canonicalGoVersion(value) {
  if (typeof value !== "string") {
    return false;
  }
  const match =
    /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+incompatible)?$/.exec(
      value,
    );
  return Boolean(
    match &&
    (!match[1] || match[1].split(".").every((part) => !/^0[0-9]+$/.test(part))),
  );
}

/** Read-only providers whose metadata is not JSON, with explicit uncertainty. */
export async function distributionState(item, options, base) {
  const read = (url, onError = options.onError) =>
    registryDocument(url, { ...options, onError }, "text");
  if (item.registry === "maven-central") {
    if (!/^[\w.-]+:[\w.-]+$/.test(item.name)) {
      return { registry_state_reason: "unresolved Maven coordinates" };
    }
    const [group, artifact] = item.name.split(":");
    const directory = `${base}/${group.replaceAll(".", "/")}/${artifact}`;
    const url = `${directory}/maven-metadata.xml`;
    const state = { registry_evidence_url: url };
    const failures = [];
    const report = (target) => (error) => {
      const message = `Maven ${target} lookup failed: ${error.message}`;
      failures.push(message);
      if (error.http_status) {
        state.registry_http_status = error.http_status;
      }
      options.onError?.({ ...error, message });
    };
    const metadata = await read(url, report("metadata"));
    if (
      metadata === null ||
      (typeof metadata === "string" && /<metadata[\s>]/.test(metadata))
    ) {
      state.exists = metadata !== null;
    } else if (metadata !== undefined) {
      failures.push("Maven lookup returned invalid metadata");
    }
    state.latest_version = /<(?:release|latest)>([^<]+)<\//.exec(
      metadata ?? "",
    )?.[1];
    if (item.version && !/[${}/\\]/.test(item.version)) {
      state.version_evidence_url = `${directory}/${encodeURIComponent(item.version)}/${artifact}-${encodeURIComponent(item.version)}.pom`;
      const exact = await read(
        state.version_evidence_url,
        report("exact-version"),
      );
      if (
        exact === null ||
        (typeof exact === "string" &&
          /<project(?:\s[^>]*)?>[\s\S]*<\/project\s*>/.test(exact))
      ) {
        state.manifest_version_exists = exact !== null;
      } else {
        state.version_state = "manifest-version-unknown";
        if (exact !== undefined) {
          failures.push("Maven exact-version lookup returned invalid metadata");
        }
      }
      if (state.manifest_version_exists) {
        state.exists = true;
      }
    }
    if (failures.length) {
      state.registry_state_reason = failures.join("; ");
    }
    if (!item.version) {
      state.version_state = "manifest-version-unresolved";
    } else if (state.manifest_version_exists === false) {
      state.version_state = olderVersion(item.version, state.latest_version)
        ? "stale-manifest-version"
        : "manifest-version-absent";
    }
    return state;
  }
  if (item.registry === "go-modules") {
    const module = item.name
      .replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`)
      .split("/")
      .map(encodeURIComponent)
      .join("/");
    const url = `${base}/${module}/@v/list`;
    const list = await read(url);
    const latest = await read(`${base}/${module}/@latest`);
    const tags =
      typeof list === "string"
        ? list.split(/\r?\n/).filter(Boolean)
        : undefined;
    const validList = tags?.every(canonicalGoVersion);
    let version;
    try {
      const candidate = JSON.parse(latest)?.Version;
      if (canonicalGoVersion(candidate)) {
        version = candidate;
      }
    } catch {
      /* Non-JSON is unknown. */
    }
    // Exact module version: the proxy serves @v/<version>.info only once the
    // tag has been fetched, independent of @latest or a stale list cache.
    let exact = {};
    if (item.version && canonicalGoVersion(item.version)) {
      const evidence = `${base}/${module}/@v/${encodeURIComponent(item.version)}.info`;
      const info = await read(evidence);
      let found;
      try {
        found = JSON.parse(info)?.Version;
      } catch {
        found = undefined;
      }
      exact =
        info === null
          ? { version_evidence_url: evidence, manifest_version_exists: false }
          : found === item.version
            ? {
                exists: true,
                version_evidence_url: evidence,
                manifest_version_exists: true,
              }
            : {
                version_evidence_url: evidence,
                version_state: "manifest-version-unknown",
              };
      if (exact.manifest_version_exists === false) {
        exact.version_state = olderVersion(item.version, version)
          ? "stale-manifest-version"
          : "manifest-version-absent";
      }
    }
    return {
      registry_evidence_url: url,
      ...((!version && !(list === null && latest === null)) ||
      validList === false
        ? {
            registry_state_reason:
              "Go proxy lookup failed or returned invalid metadata",
          }
        : {}),
      ...(version
        ? { exists: true, latest_version: version }
        : list === null && latest === null
          ? { exists: false }
          : {}),
      ...(validList ? { tagged_release_exists: tags.length > 0 } : {}),
      ...(validList && tags.length === 0 && version
        ? { version_state: "no-tagged-release" }
        : {}),
      ...exact,
    };
  }
  return {
    registry_state_reason:
      "public registry lookup is unsupported; publication is unverified",
  };
}
