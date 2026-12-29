import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { collectAdvisories } from "../scripts/npm-advisories.mjs";

test(
  "installed command-stream safely handles bounded glob expansions",
  { timeout: 10000 },
  () => {
    const result = spawnSync(
      process.execPath,
      [
        "--max-old-space-size=64",
        "--stack-size=256",
        fileURLToPath(
          new URL("../../experiments/issue-32/glob-guard.mjs", import.meta.url),
        ),
        "--guard",
      ],
      { encoding: "utf8", maxBuffer: 64 * 1024, timeout: 5000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /installed glob guard passed/);
  },
);

test("the gh-manager browser can use SQLite without an install script", () => {
  const manager = createRequire(
    import.meta.resolve("@link-foundation/gh-manager"),
  );
  const browser = createRequire(manager.resolve("browser-commander"));
  const Database = browser("better-sqlite3");
  const db = new Database(":memory:");
  try {
    assert.deepEqual(db.prepare("SELECT 1 AS ok").get(), { ok: 1 });
  } finally {
    db.close();
  }
});

test("npm audit resolves indirect advisories and rejects incomplete reports", () => {
  assert.throws(() => collectAdvisories({}, true), /without advisory evidence/);
  assert.equal(collectAdvisories({}).size, 0);
  assert.equal(collectAdvisories({}, false, { total: 0 }).size, 0);
  for (const counts of [{ high: 1 }, { total: 2 }, { total: "0" }]) {
    assert.throws(() => collectAdvisories({}, false, counts), /npm audit/);
  }
  const indirect = { via: ["direct"] };
  const advisory = { severity: "moderate", source: 123 };
  assert.deepEqual(
    [...collectAdvisories({ indirect, direct: { via: [advisory] } }).keys()],
    ["123"],
  );
  for (const direct of [null, { via: [] }, { via: [{}] }, indirect]) {
    assert.throws(
      () => collectAdvisories({ indirect, direct }),
      /npm advisory/,
    );
  }
});

test("CI installs on a Node range meeting the locked browser engine", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  const { packages } = JSON.parse(read("../package-lock.json"));
  const minimum = packages["node_modules/browser-commander"].engines.node;
  assert.match(minimum, /^>=\d+\.\d+\.\d+$/);
  const { jobs } = parse(read("../../.github/workflows/release.yml"));
  const installs = Object.values(jobs).filter(({ steps }) =>
    steps.some(({ run }) =>
      /npm ci .*--prefix js|simulate-fresh-merge\.sh/.test(run),
    ),
  );
  assert.ok(installs.length > 0);
  for (const { steps, strategy } of installs) {
    const setup = steps.find(({ uses }) =>
      uses?.startsWith("actions/setup-node@"),
    );
    const version = setup.with["node-version"];
    if (version === "${{ matrix.node }}") {
      assert.deepEqual(strategy.matrix.node, [minimum.replace(">=", "^")]);
      assert.deepEqual(
        strategy.matrix.include.map((entry) => entry.node),
        [minimum.slice(2)],
      );
    } else {
      assert.equal(version, minimum.replace(">=", "^"));
    }
  }
});

test("Dependabot leaves transitive security updates eligible in both lockfiles", () => {
  const { updates } = parse(
    readFileSync(
      new URL("../../.github/dependabot.yml", import.meta.url),
      "utf8",
    ),
  );
  for (const [ecosystem, directory] of [
    ["cargo", "/rust"],
    ["npm", "/js"],
  ]) {
    const rule = updates.find(
      (entry) =>
        entry["package-ecosystem"] === ecosystem &&
        entry.directories?.includes(directory) &&
        !entry["target-branch"],
    );
    assert.ok(rule, `missing default-branch updates for ${directory}`);
    // Name filters belong on groups. An allowlist here blocked the indirect
    // cookie update before Dependabot even checked the WebDriver constraint.
    assert.equal(rule.allow, undefined, `${ecosystem} limits security updates`);
    assert.equal(
      rule.ignore,
      undefined,
      `${ecosystem} ignores security updates`,
    );
  }
});

test("Dependabot includes the harness, fixture trees and repository tooling", () => {
  const { updates } = parse(
    readFileSync(
      new URL("../../.github/dependabot.yml", import.meta.url),
      "utf8",
    ),
  );
  for (const entry of updates) {
    assert.ok(
      entry.cooldown?.["default-days"] >= 7,
      entry["package-ecosystem"],
    );
  }
  const rule = (name) =>
    updates.find((entry) => entry["package-ecosystem"] === name);
  for (const name of [
    "cargo",
    "npm",
    "pip",
    "nuget",
    "dotnet-sdk",
    "maven",
    "gradle",
    "gomod",
    "composer",
    "swift",
    "docker",
  ]) {
    assert.ok(rule(name)?.directories.includes("/tests/fixtures/**"), name);
  }
  assert.ok(
    rule("cargo").directories.includes("/experiments/rust-discovery-harness"),
  );
  for (const name of ["github-actions", "pre-commit"]) {
    assert.equal(rule(name).directory, "/");
  }
});

test("fixture workflows exercise the Go and Swift manifest floors", () => {
  const root = new URL("../../tests/fixtures/links-notation/", import.meta.url);
  const read = (file) => readFileSync(new URL(file, root), "utf8");
  const jobs = (name) => parse(read(`.github/workflows/${name}.yml`)).jobs;

  const go = read("go/go.mod").match(/^go (\S+)/m)[1];
  const goJobs = jobs("go");
  assert.deepEqual(goJobs.test.strategy.matrix.go, [go, "stable"]);
  assert.ok(goJobs.lint.steps.some((step) => step.with?.["go-version"] === go));

  const swift = read("Package.swift").match(
    /^\/\/ swift-tools-version:([\d.]+)/,
  )[1];
  const swiftJobs = jobs("swift");
  const images = swiftJobs.test.strategy.matrix.include
    .map(({ image }) => image)
    .filter(Boolean);
  assert.equal(images.length, 2);
  assert.ok(images.includes(swiftJobs.lint.container.image));
  assert.ok(images.some((image) => image.startsWith(`swift:${swift}.0-`)));
  for (const image of images) {
    assert.ok(image.startsWith(`swift:${swift}.`));
    assert.match(image, /@sha256:[a-f0-9]{64}$/);
  }
});

test("Kotlin/JS locks its test runner and security resolutions", () => {
  const root = new URL(
    "../../tests/fixtures/links-notation/kotlin/",
    import.meta.url,
  );
  const read = (file) => readFileSync(new URL(file, root), "utf8");
  const build = read("build.gradle.kts");
  const lock = read("kotlin-js-store/yarn.lock")
    .replaceAll("\r\n", "\n")
    .split("\n\n");
  const mocha = build.match(/versions\.mocha\.version = "([^"]+)"/)[1];
  assert.ok(
    lock.some((entry) =>
      entry.startsWith(`mocha@${mocha}:\n  version "${mocha}"`),
    ),
  );
  for (const name of ["diff", "glob", "minimatch", "serialize-javascript"]) {
    const floor = build.split(`resolution("${name}", "^`)[1].split('"')[0];
    assert.ok(
      lock.some(
        (entry) =>
          entry.startsWith(`"${name}@>=${floor} `) &&
          entry.includes(`\n  version "${floor}"`),
      ),
      name,
    );
  }
});
