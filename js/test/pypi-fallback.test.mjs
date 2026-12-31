import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPublisher } from "../src/publishers.mjs";
import { providerOperation } from "../src/provider-driver.mjs";

const job = (name, password = true, environment = "") => `  ${name}:
    ${environment}
    steps:
      - uses: pypa/gh-action-pypi-publish@release/v1
        with:
          packages-dir: dist
          ${password ? "password: ${{ secrets.PYPI_API_TOKEN }}" : ""}
`;
async function publisher(environment) {
  return detectPublisher(
    ".",
    [
      {
        name: "python.yml",
        contents: `on: push
permissions:
  id-token: write
jobs:
${job("auto", true, environment)}${job("manual")}${job("current", false)}`,
      },
    ],
    "pypi",
  );
}

for (const state of ["configured", "absent", "unknown"]) {
  test(`PyPI fallback ${state} across shared repository and inherited scopes`, async () => {
    const result = await publisher();
    assert.match(result.warnings[0], /Secret availability unknown/);
    const pkg = {
      registry: "pypi",
      warnings: [...result.warnings, "keep"],
      token_fallbacks: result.fallbacks,
      trusted_publishing: true,
      publisher_settings_verified: false,
    };
    const calls = [];
    const github = {
      rest: {
        request: async (url) => {
          calls.push(url);
          if (url.includes("organization-secrets")) {
            if (state === "unknown") {
              throw new Error("denied");
            }
            if (state === "configured") {
              return { total_count: 1, secrets: [{ name: "pypi_api_token" }] };
            }
          }
          return { total_count: 0, secrets: [] };
        },
      },
    };
    const report = await providerOperation(
      {
        operation: "status",
        slug: "org/repo",
        report: { packages: [pkg, structuredClone(pkg)] },
      },
      github,
    );
    assert.equal(calls.length, 2);
    assert.ok(calls.every((url) => url.startsWith("/repos/org/repo/actions/")));
    for (const item of report.packages) {
      assert.deepEqual(
        item.token_fallbacks.map((f) => [
          f.job,
          f.availability,
          f.selected_method,
        ]),
        ["auto", "manual"].map((j) => [
          j,
          state,
          { configured: "token", absent: "oidc", unknown: "unknown" }[state],
        ]),
      );
      assert.equal(item.warnings.includes("keep"), true);
      assert.equal(
        item.warnings.some((w) => w.includes("Secret availability unknown")),
        state === "unknown",
      );
      assert.equal(item.trusted_publishing, true);
      assert.equal(item.publisher_settings_verified, false);
    }
  });
}

test("environment secrets are job specific and incomplete metadata stays unknown", async () => {
  const { fallbacks, warnings } = await publisher("environment: Test Release");
  const pkg = { token_fallbacks: fallbacks, warnings };
  const github = {
    rest: {
      request: async (url) => {
        if (url.includes("/environments/Test%20Release/")) {
          return { secrets: [{ name: "PYPI_API_TOKEN" }], total_count: 1 };
        }
        return { secrets: [], total_count: 1 };
      },
    },
  };
  await providerOperation(
    { operation: "status", slug: "org/repo", report: { packages: [pkg] } },
    github,
  );
  assert.deepEqual(
    pkg.token_fallbacks.map((f) => f.availability),
    ["configured", "unknown"],
  );
  assert.match(pkg.warnings.at(-1), /manual/);
  assert.doesNotMatch(pkg.warnings.at(-1), /auto|current/);
});
