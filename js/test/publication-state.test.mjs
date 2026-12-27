/* global Response */
import assert from "node:assert/strict";
import { test } from "node:test";
import { probePackage, probeRegistryState } from "../src/registry-state.mjs";
import { buildPlans, planMode } from "../src/plan.mjs";

const pkg = (registry, name, version = "1.1.0") => ({
  registry,
  name,
  version,
});
const fetchWith = (response) => async (url) => {
  const value = response(url);
  return new Response(
    typeof value.body === "string" ? value.body : JSON.stringify(value.body),
    { status: value.status ?? 200 },
  );
};

test("npm exact presence survives a missing latest document and unpublish root metadata", async () => {
  const state = await probePackage(pkg("npm", "si-units"), {
    fetch: fetchWith((url) =>
      url.endsWith("/1.1.0")
        ? { body: { name: "si-units", version: "1.1.0" } }
        : { status: 404, body: {} },
    ),
  });
  assert.equal(state.exists, true);
  assert.equal(state.manifest_version_exists, true);
  assert.equal(state.latest_version, undefined);
});

test("failed or invalid exact metadata remains unknown, never absent", async () => {
  for (const result of [
    { status: 403, body: {} },
    { status: 429, body: {} },
    { status: 500, body: {} },
    { body: {} },
  ]) {
    const state = await probePackage(pkg("npm", "package"), {
      fetch: fetchWith((url) =>
        url.endsWith("/latest")
          ? { body: { name: "package", version: "1.0.0" } }
          : result,
      ),
    });
    assert.equal(state.exists, true);
    assert.equal(state.manifest_version_exists, undefined);
  }
});

test("an unsupported exact lookup preserves package setup for RubyGems", async () => {
  const item = pkg("rubygems", "library");
  const state = await probePackage(item, {
    fetch: fetchWith(() => ({ body: { name: "library", version: "1.0.0" } })),
  });
  assert.equal(state.version_state, "manifest-version-unknown");
  assert.equal(
    planMode({ ...state, exists_on_registry: state.exists }),
    "attach",
  );
});

test("absent older source is stale and exact public URL is retained", async () => {
  const state = await probePackage(pkg("npm", "package", "1.0.0"), {
    fetch: fetchWith((url) =>
      url.endsWith("/latest")
        ? { body: { name: "package", version: "2.0.0" } }
        : { status: 404, body: {} },
    ),
  });
  assert.equal(state.version_state, "stale-manifest-version");
  assert.match(state.version_evidence_url, /\/1.0.0$/);
});

test("Maven checks exact coordinates, Packagist versions and Go pseudo-versions", async () => {
  const maven = await probePackage(
    pkg("maven-central", "org.example:library"),
    {
      fetch: fetchWith((url) =>
        url.endsWith(".xml")
          ? {
              body: "<metadata><versioning><release>1.0.0</release></versioning></metadata>",
            }
          : { status: 404, body: "missing" },
      ),
    },
  );
  assert.equal(maven.exists, true);
  assert.equal(maven.manifest_version_exists, false);
  assert.equal(maven.version_state, "manifest-version-absent");
  const packagist = await probePackage(pkg("packagist", "org/library"), {
    fetch: fetchWith(() => ({
      body: {
        packages: {
          "org/library": [{ version: "v1.1.0" }, { version: "v1.0.0" }],
        },
        minified: "composer/2.0",
      },
    })),
  });
  assert.equal(packagist.manifest_version_exists, true);
  const urls = [];
  const go = await probePackage(pkg("go-modules", "example.com/Module", null), {
    fetch: fetchWith((url) => {
      urls.push(url);
      return {
        body: url.endsWith("/list")
          ? ""
          : { Version: "v0.0.0-20261029123456-123456abcdef" },
      };
    }),
  });
  assert.equal(go.exists, true);
  assert.equal(go.tagged_release_exists, false);
  assert.equal(go.version_state, "no-tagged-release");
  assert.ok(urls.every((url) => url.includes("!module")));
  assert.match(
    (await probePackage(pkg("conan", "library"))).registry_state_reason,
    /unsupported/,
  );
});

test("Packagist invalid responses stay unknown and older versions are stale", async () => {
  for (const body of [{}, { packages: { "org/library": [{}] } }]) {
    const result = await probePackage(pkg("packagist", "org/library"), {
      fetch: fetchWith(() => ({ body })),
    });
    assert.equal(result.exists, undefined);
    assert.match(result.registry_state_reason, /invalid/);
  }
  const stale = await probePackage(pkg("packagist", "org/library", "0.1.0"), {
    fetch: fetchWith(() => ({
      body: { packages: { "org/library": [{ version: "v2.0.0" }] } },
    })),
  });
  assert.equal(stale.version_state, "stale-manifest-version");
});

test("NuGet exact evidence uses normalized versions and rejects malformed indexes", async () => {
  const state = await probePackage(
    pkg("nuget", "Org.Lib", "01.2.3.0+build.9"),
    {
      fetch: fetchWith(() => ({ body: { versions: ["1.2.3"] } })),
    },
  );
  assert.equal(state.manifest_version_exists, true);
  for (const body of [
    {},
    { versions: [null] },
    ...["invalid", "1.2.3-", "1.2.3-?", "1.2.3-a..b", "1.2.3+"].map(
      (version) => ({ versions: [version] }),
    ),
  ]) {
    const state = await probePackage(pkg("nuget", "Org.Lib"), {
      fetch: fetchWith(() => ({ body })),
    });
    assert.equal(state.exists, undefined);
  }
});

test("malformed Go latest versions remain unknown rather than proving publication", async () => {
  for (const Version of [
    null,
    42,
    {},
    "",
    "invalid",
    "v1.2.3-?",
    "V1.2.3",
    "v01.2.3",
    "v1.02.3",
    "v1.2.03",
    "v1.2.3-01",
    "v1.2.3+build",
    "v1.2.3-alpha..1",
  ]) {
    const state = await probePackage(
      pkg("go-modules", "example.com/module", null),
      {
        fetch: fetchWith((url) => ({
          body: url.endsWith("/list") ? "" : { Version },
        })),
      },
    );
    assert.equal(state.exists, undefined, JSON.stringify(Version));
    assert.equal(state.version_state, undefined);
    assert.match(state.registry_state_reason, /invalid/);
  }
});

test("Go proxy accepts canonical versions and keeps malformed tagged lists unknown", async () => {
  for (const [Version, list, tagged] of [
    ["v2.3.4+incompatible", "v2.3.4+incompatible\n", true],
    ["v1.2.3-RC.1", "v1.2.3-RC.1\n", true],
    ["v1.2.3", "not-a-version\n", undefined],
    ["v1.2.3", "V1.2.3\n", undefined],
  ]) {
    const state = await probePackage(
      pkg("go-modules", "example.com/module", null),
      {
        fetch: fetchWith((url) => ({
          body: url.endsWith("/list") ? list : { Version },
        })),
      },
    );
    assert.equal(state.exists, true);
    assert.equal(state.latest_version, Version);
    assert.equal(state.tagged_release_exists, tagged);
    if (tagged === undefined) {
      assert.match(state.registry_state_reason, /invalid/);
    }
  }
});

test("Go proxy exact version uses @v/<version>.info for the manifest version", async () => {
  const { distributionState } = await import("../src/publication-state.mjs");
  const served = {
    "/@v/list": "v0.27.0\nv0.27.1\n",
    "/@latest": '{"Version":"v0.27.1"}',
    "/@v/v0.27.1.info": '{"Version":"v0.27.1","Time":"2026-01-01T00:00:00Z"}',
  };
  const fetch = async (url) => {
    const key = Object.keys(served).find((suffix) => url.endsWith(suffix));
    return key
      ? { ok: true, status: 200, text: async () => served[key] }
      : { ok: false, status: 404, text: async () => "not found" };
  };
  const item = {
    registry: "go-modules",
    name: "github.com/link-foundation/links-notation/go",
    version: "v0.27.1",
  };
  const found = await distributionState(item, { fetch }, "https://proxy.test");
  assert.equal(found.manifest_version_exists, true);
  assert.match(
    found.version_evidence_url,
    /links-notation\/go\/@v\/v0\.27\.1\.info$/,
  );
  const missing = await distributionState(
    { ...item, version: "v0.28.0" },
    { fetch },
    "https://proxy.test",
  );
  assert.equal(missing.manifest_version_exists, false);
  assert.equal(missing.version_state, "manifest-version-absent");
});

const releaseRegistries = [
  [
    "npm",
    "library",
    { name: "library", version: "2.0.0", _npmUser: { trustedPublisher: {} } },
  ],
  [
    "maven-central",
    "org.example:library",
    "<metadata><versioning><release>2.0.0</release></versioning></metadata>",
  ],
  ["nuget", "Library", { versions: ["2.0.0"] }],
  [
    "packagist",
    "org/library",
    { packages: { "org/library": [{ version: "v2.0.0" }] } },
  ],
  ["go-modules", "example.com/library", { Version: "v2.0.0" }],
];

for (const [registry, name, metadata] of releaseRegistries) {
  test(`${registry} plans from exact manifest-version evidence`, async () => {
    for (const [version, expectedMode, stepId] of [
      ["3.0.0", "release", "publish-version"],
      ["1.0.0", "stale-version", "review-manifest-version"],
      ["4.0.0", "unknown-version", "recheck-manifest-version"],
    ]) {
      const item = {
        ...pkg(
          registry,
          name,
          registry === "go-modules" ? `v${version}` : version,
        ),
        manifest: "manifest",
        publishable: true,
        workflow: "release.yml",
      };
      const state = await probePackage(item, {
        fetch: fetchWith((url) => {
          if (url.endsWith("/list")) {
            return { body: "v2.0.0\n" };
          }
          if (registry === "nuget" || registry === "packagist") {
            return { body: version === "4.0.0" ? {} : metadata };
          }
          if (/\/(?:latest|@latest|maven-metadata\.xml)$/.test(url)) {
            return { body: metadata };
          }
          if (version === "4.0.0") {
            return {
              body:
                registry === "go-modules"
                  ? { Version: null }
                  : registry === "maven-central"
                    ? "<html>invalid metadata</html>"
                    : null,
            };
          }
          return { status: 404, body: "" };
        }),
      });
      assert.equal(
        state.manifest_version_exists,
        expectedMode === "unknown-version" ? undefined : false,
      );
      const [plan] = buildPlans({
        repository: {
          github_owner: "org",
          github_repository: "repo",
          pages_workflow: "docs.yml",
        },
        packages: [
          {
            ...item,
            ...state,
            version: item.version,
            exists_on_registry: state.exists,
            trusted_publishing: state.trusted,
          },
        ],
      });
      assert.equal(plan.mode, expectedMode);
      const step = plan.steps.find((candidate) => candidate.id === stepId);
      assert.ok(step);
      assert.equal(step.kind, "manual");
      assert.equal(step.command, undefined);
      if (registry === "npm") {
        assert.ok(
          plan.steps.some((candidate) => candidate.id === "check-pages"),
        );
      }
      assert.ok(
        !plan.steps.some(
          (candidate) =>
            candidate.id === "first-publish" || candidate.id === "publish-tag",
        ),
      );
      assert.equal(
        plan.steps.some((candidate) => candidate.id === "publish-version"),
        expectedMode === "release",
      );
    }
  });
}

test("Maven retries metadata and POM independently before planning bootstrap (#126)", async () => {
  const item = {
    ...pkg("maven-central", "org.example:library"),
    publishable: true,
    manifest: "build.gradle.kts",
    gradle: {},
  };
  for (const failed of [".xml", ".pom"]) {
    const requests = [];
    const errors = [];
    const inspection = await probeRegistryState(
      { repository: { root: "." }, packages: [item] },
      {
        runIdentity: async () => undefined,
        sleep: async () => {},
        onError: (error) => errors.push(error),
        fetch: async (url) => {
          const endpoint = url.slice(-4);
          const first = !requests.includes(endpoint);
          requests.push(endpoint);
          if (first && endpoint === failed) {
            throw new TypeError("fetch failed");
          }
          return new Response(null, { status: 404 });
        },
      },
    );
    assert.deepEqual(requests, [".xml", failed, ".pom"]);
    assert.deepEqual(errors, []);
    const [plan] = buildPlans(inspection, [], {
      workflow: "publish-kotlin.yml",
    });
    assert.equal(plan.package.exists_on_registry, false);
    assert.equal(plan.package.manifest_version_exists, false);
    assert.equal(plan.package.version_state, "manifest-version-absent");
    assert.equal(plan.mode, "bootstrap");
    assert.equal(plan.steps[0].command.program, "./gradlew");
    assert.ok(plan.steps.some((step) => step.id === "verify-namespace"));
    assert.ok(
      !plan.steps.some((step) => step.id === "recheck-manifest-version"),
    );
  }
});

test("Maven reports exhausted reads without discarding independent 404 evidence (#126)", async () => {
  for (const failed of [".xml", ".pom"]) {
    const errors = [];
    const delays = [];
    const state = await probePackage(
      pkg("maven-central", "org.example:library"),
      {
        sleep: async (ms) => delays.push(ms),
        onError: (error) => errors.push(error),
        fetch: async (url) =>
          url.endsWith(failed)
            ? {
                ok: true,
                status: 200,
                text: async () => {
                  throw new TypeError("socket closed");
                },
              }
            : new Response(null, { status: 404 }),
      },
    );
    assert.deepEqual(delays, [1000, 2000, 4000]);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /socket closed/);
    assert.match(state.registry_state_reason, /socket closed/);
    if (failed === ".xml") {
      assert.equal(state.exists, undefined);
      assert.equal(state.manifest_version_exists, false);
      assert.equal(state.version_state, "manifest-version-absent");
    } else {
      assert.equal(state.exists, false);
      assert.equal(state.manifest_version_exists, undefined);
      assert.equal(state.version_state, "manifest-version-unknown");
    }
  }
});

test("Maven honors Retry-After and reports both failed lookups (#126)", async () => {
  const delays = [];
  const state = await probePackage(
    pkg("maven-central", "org.example:library"),
    {
      sleep: async (ms) => delays.push(ms),
      fetch: async (url) =>
        new Response(null, {
          status: url.endsWith(".xml") ? 503 : 403,
          headers: { "retry-after": "3" },
        }),
    },
  );
  assert.deepEqual(delays, [3000, 3000, 4000]);
  assert.match(
    state.registry_state_reason,
    /metadata.*503.*exact-version.*403/,
  );
  assert.equal(state.registry_http_status, 403);
  assert.equal(state.version_state, "manifest-version-unknown");
});
